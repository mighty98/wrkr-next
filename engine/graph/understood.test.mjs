// A finding is only certain where everything it rests on was understood. Counted on both sides: of programs that are right, by the
// kind of thing that makes them right, none may be called wrong; and mistakes that are plain stay certain.
import { execFileSync } from 'node:child_process';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openGraph } from './index.mjs';
import { Understood } from './understood/index.mjs';
import { ENUM, GIVEN, OBJECT } from './understood/java/types.mjs';

/** Something that loads both. */
const ALL = { 'all.ts': "import './c';\nimport './b';\n" };
const open = (files) => openGraph(Object.entries(files).map(([path, text]) => ({ path, text })));
/** What is told as certain, each as `name file:line`. */
const certain = (g, files) => Object.keys(files).flatMap((p) => { const x = g.proofs(p); return x ? [...x.missing.map((m) => [m.name, m]), ...x.loose.map((m) => [m.name, m]), ...x.calls.map((c) => [c.to.name, c])].filter(([, m]) => !m.why).map(([n, m]) => `${n} ${p}:${m.line}`) : []; });

const S = "import { Shelf } from './shelf';\n", ts = (b, shelf = 'export class Shelf { one() { return 1; } }\n', more = {}) => ({ 'shelf.ts': shelf, 'b.ts': S + b, ...more }), call = 'export const b = new Shelf().far();\n';
const FAR = 'class Far extends Shelf { far() { return 1; } }\n', guard = (test) => `${FAR}const is = (s: Shelf): s is Far => s instanceof Far;\nfunction must(s: Shelf): asserts s is Far {}\nexport function b(s: Shelf) { ${test} }\n`;
const body = (x, before = '') => ts(call, `${before}export class Shelf { ${x} }\n`), head = (x, before) => ts(call, `${before}export class Shelf extends ${x} { one() { return 1; } }\n`);
const go = (a, more = {}) => ({ 'go.mod': 'module shop\n\ngo 1.24\n', 'a.go': `package shop\n\n${a}`, ...more }), R = 'type R struct{}\nfunc (r R) Far() {}\n', inner = (x) => ({ 'in/i.go': `package in\n\n${x}` });
const java = (s, x, more = {}) => ({ 's/S.java': `package s;\n${s}`, 's/B.java': `package s;\nclass B { Object b(S s) { ${x} } }\n`, ...more });

/** Programs that a compiler takes, or that run: kind -> programs. */
const RIGHT = {
  'TypeScript, a class is declared in more than one place': [
    ts(call, 'export class Shelf { one() { return 1; } }\nexport interface Shelf { far(): number }\n'),
    { 'a.ts': 'interface F { far(): number }\nexport interface A extends F {}\nexport class A { go() { return this.far(); } }\n' },
    { 'a.ts': 'export interface I { one(): number }\nexport interface I { far(): number }\nexport const u = (i: I) => i.far();\n' },
    ts(call, undefined, { 'c.ts': "import '@/shelf';\ndeclare module '@/shelf' { interface Shelf { far(): number } }\n", 'tsconfig.json': '{ "compilerOptions": { "baseUrl": ".", "paths": { "@/*": ["./*"] } } }' }),
    { 'package.json': '{"name":"shop"}', 'src/shelf.ts': 'export class Shelf { one() { return 1; } }\n', 'src/index.ts': "export * from './shelf';\n", 'b.ts': `import { Shelf } from './src/shelf';\n${call}`, 'src/c.d.ts': "import 'shop';\ndeclare module 'shop' { interface Shelf { far(): number } }\n" },
    { 'shelf.ts': 'export default class Shelf { one() { return 1; } }\n', 'b.ts': `import Shelf from './shelf';\n${call}`, 'c.ts': "import './shelf';\ndeclare module './shelf' { export default interface Shelf { far(): number } }\n" },
    ts('export const b = Shelf.far();\n', 'export class Shelf { one() { return 1; } }\nexport namespace Shelf { export function far() { return 1; } }\n'),
    { 'a.ts': 'class Shelf { one() { return 1; } }\n', 'c.ts': 'export {};\ndeclare global { interface Shelf { far(): number } }\n', 'b.ts': 'const b = new Shelf().far();\n' },
  ],
  'TypeScript, what every object has': [
    ts(call, undefined, { 'c.d.ts': 'interface Object { far(): number }\n' }), ts('export const b = Shelf.far();\n', undefined, { 'c.d.ts': 'interface Function { far(): number }\n' }),
    ts('export const b = Shelf.bind(null);\nexport const c = Shelf.toString() + new Shelf().toLocaleString() + new Shelf().hasOwnProperty("a");\n'),
    { 'a.ts': 'export interface I { (n: number): void }\nexport const u = (i: I) => i.call(null, 1);\nexport const v = (i: I) => i.apply(null, [1]);\nexport interface N { new (): Date }\nexport const w = (n: N) => n.bind(null);\n' },
  ],
  'TypeScript, what a class is made of': [
    head('mix(Base)', 'const mix = <T,>(b: T): T => b;\nclass Base { far() { return 1; } }\n'), head('(Base as any)', 'class Base {}\n'), head('(Base as new () => Base & { far(): number })', 'class Base {}\n'), head('(null ?? Base)', 'class Base { far() { return 1; } }\n'),
    head('X', 'class Base { far() { return 1; } }\nconst X = Base;\n'), head('EventEmitter', "import { EventEmitter } from 'events';\n"), ts('export const b = new Shelf().get("a");\n', 'export class Shelf extends Map<string, number> { one() { return 1; } }\n'),
    ts(call, "interface Q { far(): number; z: 1 }\nexport class Shelf { one() { return 1; } }\nexport interface Shelf extends Omit<Q, 'z'> {}\n"), ts('export const b = Shelf.far();\n', 'class S { one() { return 1; } }\nexport const Shelf = Object.assign(S, { far() { return 1; } });\n'),
    { 'a.ts': 'export interface I extends Array<number> { one(): number }\nexport const u = (i: I) => i.map((x) => x);\nexport interface J extends Record<string, () => number> { one(): number }\nexport const v = (j: J) => j.far();\n' },
  ],
  'TypeScript, how a member is written': [
    body('constructor(public far: () => number = () => 1) {}'), body('declare far: () => number;'), body('accessor far = () => 1;'), body('"far"() { return 1; }'), body('["far"]() { return 1; }'), body('[k]() { return 1; }', "const k = 'far';\n"), body('[k] = () => 1;', 'const k = "fa" + "r";\n'),
    body('get far() { return () => 1; }'), body('far(): number; far(a?: 1) { return 1; }'), body('[k: `f${string}`]: any;'), body('[k: string]: any;'), { 'a.ts': 'export interface I { [k: `f${string}`]: () => number; one(): number }\nexport const u = (i: I) => i.far();\n' },
  ],
  'TypeScript, another thing of the same name': [
    { 'shelf.ts': 'export class Shelf {}\n', 'b.ts': "import { Shelf as S } from './shelf';\ntype Shelf = S & { far(): number };\nexport const b = (s: Shelf) => s.far();\n" }, { 'shelf.ts': 'export class Shelf {}\n', 'b.ts': 'export function b<Shelf extends { far(): number }>(s: Shelf) { return s.far(); }\n' },
    ts('export function b() { const s = new Shelf(); s.one(); { const s = { far() { return 1; } }; s.far(); } for (const s of [{ far() {} }]) s.far(); }\n'), ts('export function b(this: Shelf & { far(): number }) { return this.far(); }\n'),
    { 'a.ts': 'export class A { go() { return { far() { return 1; }, near() { return this.far(); } }; } two() { return function (this: { far(): number }) { return this.far(); }; } }\n' },
    { 'a.ts': 'export class A { go() { const X = class { far() { return 1; } go2() { return this.far(); } }; return new X().far(); } }\n' }, { 'a.ts': 'export interface Shelf { one(): number }\nexport const Shelf = { far() { return 1; } };\nexport const b = Shelf.far();\n' },
    { 'a.ts': 'export class A { static mk() { return new this(); } }\nexport class B extends A { far() { return 1; } }\nexport const x = B.mk().far();\n' },
  ],
  'TypeScript, a condition says more about it': [
    ...['if (s instanceof Far) return s.far();', 'if (!(s instanceof Far)) return; return s.far();', 'return s instanceof Far && s.far();', 'if (is(s)) return s.far();', 'must(s); return s.far();', "if ('far' in s && typeof s.far === 'function') return s.far();", 'switch (true) { case s instanceof Far: return s.far(); }'].map((x) => ts(guard(x))),
    { 'a.ts': "export class A { go() { if ('far' in this && typeof this.far === 'function') return this.far(); } }\n" }, { 'a.ts': 'class Far {}\nexport class A { go() { if (this instanceof B) return this.far(); } }\nexport class B extends A { far() { return 1; } }\n' },
    ts('export function b(s: Shelf) { if (s.isFar()) return s.far(); }\n', 'export class Shelf { isFar(): this is FarShelf { return true; } }\nexport class FarShelf extends Shelf { far() { return 1; } }\n'),
    ts(`${FAR}export class B { constructor(private s: Shelf) {} go() { if (this.s instanceof Far) return this.s.far(); } }\n`), ts('export function b(s: Shelf | { far(): number }) { s = { far() { return 1; } }; return s.far(); }\n'),
  ],
  'TypeScript, the compiler knows more, or is told to be silent': [
    ts('const s = Object.assign(new Shelf(), { far() { return 1; } });\nexport const b = s.far();\n'), ts(`// @ts-expect-error it is there\n${call}`), { 'shelf.d.ts': 'export class Shelf { one(): number }\n', 'shelf.js': 'export class Shelf { one() { return 1 } far() { return 2 } }\n', 'b.js': `import { Shelf } from './shelf.js';\n${call}` },
  ],
  'JavaScript, arguments that are taken in another way': [
    { 'a.js': 'export function pay(a, b) { return arguments.length; }\nexport const all = [1, 2];\npay(...all);\npay.call(null, 1, 2);\n' }, { 'a.js': 'export let pay = (a, b) => a + b;\npay = (a = 1) => a;\npay();\n' }, { 'a.ts': 'export function pay(this: Date, a: number) { return a; }\nexport function more(a?: number, ...b: number[]) { return a; }\nmore();\npay.call(new Date(), 1);\n' },
  ],
  'Go, another name for a type, and a type inside another': [
    go(`${R}type S = R\nfunc (s S) Near() {}\nfunc U(s S, r R) { s.Far(); r.Near() }\n`), go('import "shop/in"\n\ntype S = in.S\nfunc U(s *S) { s.Far(); (&S{}).Far(); new(S).Far() }\n', inner('type S struct{}\nfunc (s *S) Far() {}\n')), go(`${R}type A = R\ntype S struct { A }\nfunc U(s S) { s.Far(); s.A.Far() }\n`),
    go('import "sync"\ntype A = sync.Mutex\ntype S struct { A }\nfunc U(s *S) { s.Lock() }\n'), go('import "shop/in"\ntype S struct { in.R[int] }\nfunc U(s S) { s.Far(); s.R.Far() }\n', inner('type R[T any] struct{ v T }\nfunc (r *R[T]) Far() {}\n')),
    go('type I error\ntype S struct { error }\ntype T struct { I }\ntype J interface { error; Near() }\nfunc U(s S, i I, t T, j J) { s.Error(); i.Error(); t.Error(); j.Error() }\n'), go(`${R}type S struct { x struct { R } }\nvar g struct { S; R }\nfunc U(s S) { s.x.Far(); g.Far() }\n`),
  ],
  'Go, how a method is written and called': [
    go('type S[T any] struct{ v T }\nfunc (s *S[_]) Far() {}\ntype Q struct{}\nfunc (*(Q)) Far() {}\nfunc (Q) Near() {}\nfunc U(s S[int], q Q) { s.Far(); q.Far(); q.Near() }\n'), go(`${R}type S struct { R }\ntype I interface { Far() }\nfunc U(i I) { R.Far(R{}); (*R).Far(&R{}); S.Far(S{}); I.Far(i); f := R{}.Far; f() }\n`),
    go('func g() (int, int) { return 1, 2 }\nfunc f(a, b int) {}\nfunc U() { f(g()) }\n'), go(`${R}type S []R\nfunc U(s S, m map[string]R) { s[0].Far(); m["a"].Far(); for _, x := range s { x.Far() } }\n`), go('type S int\nconst (\n\tA S = iota\n\tB\n)\nfunc (s S) Far() {}\nfunc U() { A.Far(); B.Far() }\n'),
  ],
  'Go, another thing of the same name': [
    ...['if s := (R{}); true { s.Far() }', 'f := func(s R) { s.Far() }; f(R{})', 'for _, s := range []R{} { s.Far() }', 'var a any; switch s := a.(type) { case R: s.Far() }', 'var c chan R; select { case s := <-c: s.Far() }', 'type S struct { R }; S{}.Far()', '{ s := R{}; s.Far() }; _ = s', 'New := func() R { return R{} }; New().Far()'].map((x) => go(`${R}type S struct{}\nfunc New() S { return S{} }\nfunc U(s S) { ${x} }\n`)),
    go(`${R}type S struct{}\ntype I interface{ Far() }\nfunc U[S I](s S) { s.Far(); var t S; t.Far() }\ntype B[T I] struct { v T }\nfunc (b B[S]) Do(x S) { x.Far(); b.v.Far() }\n`), go('import . "shop/in"\nfunc U(s S) { s.Far() }\n', inner('type S struct{}\nfunc (s S) Far() {}\n')), go('import "other.org/in"\nfunc U(s in.S) { s.Far(); in.S{}.Far() }\n', inner('type S struct{}\n')),
  ],
  'Go, one package for each system, a test and a folder with two programs': [
    { ...go(R), 's_linux.go': 'package shop\n\ntype S struct { R }\n', 's_windows.go': 'package shop\n\ntype S struct{}\nfunc (s S) Far() {}\n', 'u.go': 'package shop\n\nfunc U(s S) { s.Far() }\n' }, { ...go(''), 's_linux.go': 'package shop\n\ntype S struct{}\nfunc (s S) Far() {}\nfunc U(s S) { s.Far() }\n', 's_windows.go': 'package shop\n\ntype S struct{}\n' },
    { ...go('type S struct{}\n'), 'x_test.go': 'package shop\n\ntype T = S\nfunc (t T) Far() {}\nfunc U(s S) { s.Far() }\n' }, { ...go('type S struct{}\n'), 'a_test.go': 'package shop_test\n\ntype S struct{}\nfunc (s S) Far() {}\nfunc U(s S) { s.Far(); S{}.Far() }\n' },
    { 'go.mod': 'module shop\n', 'a.go': '//go:build ignore\n\npackage main\n\ntype S struct{}\nfunc (s S) Far() {}\nfunc main() { S{}.Far() }\n', 'b.go': '//go:build ignore\n\npackage main\n\ntype S struct{}\nfunc main() { var s S; _ = s }\n' },
  ],
  'Go, a program writes a part of the package': [
    go('//go:generate stringer -type=S\ntype S int\nfunc U(s S) { s.String() }\n'), go('//go:generate go run ./tools/gen -out ./in\n', inner('type S struct{}\nfunc U(s S) { s.Far() }\n')), go('import "shop/in"\ntype S struct { in.R }\nfunc U(s S) { s.Far() }\n', inner('//go:generate mk\ntype R struct{}\n')), go('// struct S { int a; };\nimport "C"\ntype S struct { C.struct_S }\nfunc U(s S) { s.Far() }\n'),
  ],
  'Java, what the language gives': [
    java('record S(int far) {}\n', 'return s.far();'), java('enum S { A }\n', 'S.values(); S.valueOf("A"); return s.name() + s.ordinal() + s.compareTo(S.A) + S.A.name() + s.getDeclaringClass();'), java('interface S { int one(); }\n', 'return s.getClass().getName() + s.hashCode() + s.equals(s) + s.toString();'), java('class S {}\n', 'S[] l = new S[1]; return l.clone().length;'),
    java('import java.lang.annotation.*;\n@Retention(RetentionPolicy.RUNTIME) @interface S { int far(); }\n', 'return s.far() + s.annotationType().getName();'),
  ],
  'Java, where a method comes from': [
    java('interface S extends AutoCloseable, Comparable<S> {}\n', 's.close(); return s.compareTo(s);'), java('class S { T near() { return null; } S near(int... a) { return this; } Object far() { return 1; } }\nclass T {}\n', 'return s.near(1).far();'), java('class S { T near(int a) { return null; } S near(String a) { return this; } Object far() { return 1; } }\nclass T {}\n', 'return s.near("x").far();'), java('interface AutoCloseable { int far(); }\ninterface S extends AutoCloseable {}\n', 'return s.far();'), java('import x.y.AutoCloseable;\ninterface S extends AutoCloseable {}\n', 'return s.far();'),
    java('interface S extends AutoCloseable { int far(); }\nclass Z { int near() { return 1; } }\nclass C { S s; void c() { int a = s.far(); Z s = new Z(); s.near(); } }\n', 'return s.far();'),
    java('interface I<T> { default T far() { return null; } }\nclass S implements I<String> {}\n', 'return s.far();'), java('interface I { default int far() { return 1; } }\nenum S implements I { A { public int far() { return 2; } } }\n', 'return S.A.far() + s.far();'), java('abstract class P<T extends P<T>> { abstract T self(); T near() { return self(); } }\nclass S extends P<S> { S self() { return this; } Object far() { return 1; } }\n', 'return s.near().far();'),
    java('class P { static class In { Object far() { return 1; } } }\nclass S extends P { Object b(In i) { new In().far(); return i.far(); } }\nclass In { }\n', 'return new S.In().far();'), java('class S { class In { Object go() { return S.this.far(); } } Object far() { return 1; } }\n', 'return s.new In().go();'),
  ],
  'Java, another thing of the same name': [
    ...['class S { Object far() { return 1; } } return new S().far();', 'return new S() { Object far() { return 1; } }.far();', 'if (s instanceof F f) return f.far(); return null;', 'Object o = s; return switch (o) { case F s2 -> s2.far(); default -> 2; };', 'for (F t : new F[0]) t.far(); return null;', '{ S x = new S(); x.toString(); } { F x = new F(); x.far(); } return null;', 'var x = new F(); return x.far();'].map((x) => java('class S {}\nclass F extends S { Object far() { return 1; } }\n', x)),
    { 's/S.java': 'package s;\nclass S {}\ninterface F { Object far(); }\n', 's/B.java': 'package s;\nclass B<S extends F> { S f; Object b(S s) { f.far(); return s.far(); } }\n' }, { 's/S.java': 'package s;\nclass S {}\n', 't/S.java': 'package t;\npublic class S { public Object far() { return 1; } }\n', 's/B.java': 'package s;\nimport t.S;\nclass B { Object b(S s) { return s.far(); } }\n' },
    { 's/List.java': 'package s;\npublic class List {}\n', 's/B.java': 'package s;\nimport java.util.List;\nclass B { Object b(List<String> l, java.util.List<String> m) { return l.size() + m.size(); } }\n' }, { 's/List.java': 'package s;\npublic class List {}\n', 't/B.java': 'package t;\nimport java.util.*;\nclass B { Object b(List<String> l) { return l.size(); } }\n' },
  ],
  'Java, a mark that writes code': [
    java('import lombok.Builder;\n@Builder class S { int a; }\n', 'return S.builder();'), java('import lombok.Builder;\nclass S { int a; @Builder S(int a) { this.a = a; } }\n', 'return S.builder();'), java('import lombok.Builder;\nclass S { int a; @Builder static S of(int a) { return new S(); } }\n', 'return S.builder();'), java('import lombok.Getter;\nclass P { @Getter int far; }\nclass S extends P {}\n', 'return s.getFar();'),
  ],
  'Python, a program gives a file its names': [
    ...['for n in ("far",):\n    locals()[n] = 1\n', 'for n in ("far",):\n    vars()[n] = 1\n', 'globals()["far"] = 1\n', 'import sys\nme = sys.modules[__name__]\nsetattr(me, "far", 1)\n', 'exec("far = 1")\n', 'def __getattr__(n):\n    return 1\n', 'from other import *\n', 'try:\n    from other import far\nexcept ImportError:\n    far = None\n', 'if True:\n    far = 1\n', 'import sys\nsys.modules[__name__] = 1\n', '(far := 1)\n', 'with open("x") as far:\n    pass\n', 'match 1:\n    case far:\n        pass\n'].map((m) => ({ 'm.py': m, 'b.py': 'from m import far\nfar\n' })),
    { 'm.py': '', 'c.py': 'import m\nm.far = 1\n', 'b.py': 'import c\nfrom m import far\n' }, { 'm.py': '', 'c.py': 'import builtins\nbuiltins.far = 1\n', 'b.py': 'import c\nprint(far)\n' },
  ],
  'Python, arguments that are taken in another way': [
    { 'a.py': 'import functools\ndef pay(a, b):\n    return a\npay = functools.partial(pay, 1)\npay(2)\n' }, { 'a.py': 'from kit import more\n@more\ndef pay(a, b):\n    return a\npay(1)\n' }, { 'a.py': 'def pay(a, b=1, *c, **d):\n    return a\npay(1)\npay(1, 2, 3, e=4)\nl = [1]\npay(*l)\n' }, { 'a.py': 'def pay(a, b):\n    return a\ndef use(pay):\n    return pay(1)\n' },
    { 'a.py': 'class A:\n    def one(self, a):\n        return a\n    def go(self):\n        return self.one()\nclass B(A):\n    def one(self):\n        return 1\nB().go()\n' }, { 'a.py': 'class A:\n    def one(self):\n        return 1\n', 'c.py': 'from a import A\nA.one = lambda self, x: x\n', 'b.py': 'from a import A\nimport c\nA().one(3)\n' },
  ],
};

/** Programs with one plain mistake: kind -> [what has to be told, the files]. */
const WRONG = {
  'TypeScript, no such method': [
    ['far b.ts:2', ts(call)], ['far b.ts:2', ts(call, 'class Base { near() { return 1; } }\nexport class Shelf extends Base { one() { return 1; } }\n')], ['far b.ts:2', ts(call, "const k = 'near';\nexport class Shelf { [k]() { return 1; } get two() { return 1; } three = () => 1; constructor(public four = 1) {} }\n")],
    ['far b.ts:2', ts('export class B { constructor(private s: Shelf) {} go() { return this.s.far(); } }\n')], ['far b.ts:2', ts('export const b = Shelf.far();\n')], ['far b.ts:2', ts(call, 'export class Shelf { one() { return 1; } }\nexport interface Shelf { near(): number }\n')],
    ['far b.ts:2', ts('export function b(s: Shelf) { const one = s.one(); return one + s.far(); }\n')], ['far a.ts:1', { 'a.ts': 'export class A { go() { return this.far(); } }\n' }], ['far a.ts:2', { 'a.ts': 'export interface I { one(): number }\nexport const u = (i: I) => i.far();\n' }],
  ],
  'TypeScript, the compiler rejects it, whatever a program puts there while it runs': [
    ['far b.ts:2', ts(call, undefined, { 'c.ts': `${S}(Shelf.prototype as any).far = () => 1;\n`, ...ALL })], ['far b.ts:2', ts(call, undefined, { 'c.ts': `${S}Object.assign(Shelf.prototype, { far: () => 1 });\n`, ...ALL })],
    ['far b.ts:2', ts('export const b = Shelf.far();\n', undefined, { 'c.ts': `${S}(Shelf as any).far = () => 1;\n`, ...ALL })],
  ],
  'TypeScript and JavaScript, a name that is not given, and wrong arguments': [
    ['pay b.js:1', { 'a.js': 'export const other = 1;\n', 'b.js': "import { pay } from './a.js';\npay(1);\n" }], ['pay a.ts:2', { 'a.ts': 'function pay(a: number, b: number) { return a + b; }\nexport const x = pay(1);\n' }], ['Shelf.one b.ts:2', ts('export const b = new Shelf().one();\n', 'export class Shelf { one(a: number) { return a; } }\n')],
  ],
  'Go, no such method': [
    ['Far a.go:4', go('type S struct{}\nfunc U(s S) { s.Far() }\n')], ['Far a.go:6', go('type R struct{}\nfunc (r R) Near() {}\ntype S struct { R; n int }\nfunc U(s S) { s.Far() }\n')], ['Far a.go:6', go('type A struct{}\ntype S = A\nfunc (s S) Near() {}\nfunc U(s S) { s.Far() }\n')],
    ['Far a.go:4', go('type I interface { Near() }\nfunc U(i I) { i.Far() }\n')], ['Far a.go:5', go('import "shop/in"\n\nfunc U(s *in.S) { s.Far() }\n', inner('type S struct{}\nfunc (s *S) Near() {}\n'))], ['Far a.go:4', go('type S[T any] struct{ v T }\nfunc U(s S[int]) { s.Far() }\n')], ['Far a.go:6', go('type S struct{}\nfunc New() S { return S{} }\nfunc U() {\nx := New(); x.Far() }\n')],
  ],
  'Go, wrong arguments': [['f a.go:4', go('func f(a, b int) {}\nfunc U() { f(1) }\n')], ['S.Near a.go:5', go('type S struct{}\nfunc (s S) Near(n int) {}\nfunc U(s S) { s.Near() }\n')]],
  'Java, no such method': [
    ['far s/B.java:2', java('class S {}\n', 'return s.far();')], ['far s/B.java:2', java('class P { int near() { return 1; } }\nclass S extends P {}\n', 'return s.far();')], ['far s/B.java:2', java('enum S { A, B }\n', 'return s.far();')], ['far s/B.java:2', java('record S(int near) {}\n', 'return s.far();')],
    ['far s/B.java:2', java('import java.io.Serializable;\ninterface S extends AutoCloseable, Comparable<S>, Serializable { T near(); }\nclass T {}\n', 'return s.near().far();')],
    ['far s/B.java:2', java('class S { T near() { return null; } S near(int a) { return this; } }\nclass T {}\n', 'return s.near().far();')],
    ['far s/B.java:2', java('interface I { int near(); }\ninterface S extends I {}\n', 'return s.far();')], ['far s/B.java:2', java('@Deprecated class S { @SuppressWarnings("x") int a; }\n', 'return s.far();')], ['far s/B.java:2', java('class S { static class In {} }\n', 'return new S.In().far();')],
  ],
  'Java, wrong arguments': [['S.one s/B.java:2', java('class S { int one(int a) { return a; } }\n', 'return s.one();')]],
  'Python, a name that is not given, and wrong arguments': [
    ['pay b.py:1', { 'a.py': 'other = 1\n', 'b.py': 'from a import pay\npay(1)\n' }], ['pay a.py:3', { 'a.py': 'def pay(a, b):\n    return a\npay(1)\n' }], ['pay b.py:3', { 'a.py': 'def pay(a):\n    return a\n', 'b.py': 'from a import pay\n\npay(1, 2)\n' }], ['A.one a.py:5', { 'a.py': 'class A:\n    def one(self):\n        return 1\n\nA().one(3)\n' }],
  ],
};

for (const [kind, programs] of Object.entries(RIGHT)) test(`right, and nothing is told as certain: ${kind}`, async () => {
  const wrong = [];
  for (const files of programs) { const l = certain(await open(files), files); if (l.length) wrong.push([l, files]); }
  assert.deepEqual(wrong, []);
});
for (const [kind, programs] of Object.entries(WRONG)) test(`a plain mistake is certain: ${kind}`, async () => {
  const wrong = [];
  for (const [want, files] of programs) { const l = certain(await open(files), files); if (l.join() !== want) wrong.push([want, l, files]); }
  assert.deepEqual(wrong, []);
});

// What the reader of a language has never heard of must stop it. So each kind of thing that the grammar knows and that stands in
// a right program is, one after the other, given a name that nobody has heard of: no program may turn out wrong by that.
for (const lang of ['TypeScript', 'JavaScript', 'Go', 'Java', 'Python']) test(`a gap in what is understood never makes a certain finding: ${lang}`, async () => {
  const wrong = [];
  for (const [kind, programs] of Object.entries(RIGHT)) if (kind.startsWith(lang)) for (const files of programs) {
    const g = await open(files), { resolver: r } = g, { given } = r.understood, kinds = new Set();
    const bend = (unheard) => {
      const u = new Understood(given), of = u.files.of.bind(u.files), bent = new Set();
      u.files.of = (...about) => { const f = of(...about); if (!bent.has(f)) { bent.add(f); for (const n of f.root.all()) if (n.named && n.up) { if (unheard === n.type) n.type = 'unheard_of'; else if (!unheard) kinds.add(n.type); } } return f; };
      r.understood = u;
      return certain(g, files);
    };
    bend(null);
    for (const k of kinds) { const l = bend(k); if (l.length) wrong.push([k, l, files]); }
  }
  assert.deepEqual(wrong, []);
});

const javap = (name) => { try { return execFileSync('javap', ['-protected', name], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }); } catch { return null; } };
test('what every object, every enum and an interface of Java has is what Java says', { skip: !javap('java.lang.Object') && 'there is no Java here' }, () => {
  const has = (name) => [...javap(name).matchAll(/ (\w+)\([^)]*\)[^;]*;/g)].map((m) => m[1]);
  assert.deepEqual([...new Set(has('java.lang.Object'))].sort(), [...OBJECT].sort());
  // (`values` is written into each enum by the compiler)
  assert.deepEqual([...new Set(has('java.lang.Enum'))].filter((n) => !OBJECT.has(n)).concat('values').sort(), [...ENUM].sort());
  for (const [name, methods] of GIVEN) assert.deepEqual([...new Set(has(name))], methods, name);
});

test('a file that had to be let go and is read again is still the same one', async () => {
  // (more text than is open at a time stands between the class and the line that gives it another method)
  const long = (n) => `# far ${'x'.repeat(1.1e6)}\nn = ${n}\n`, files = { 'p.py': 'class C:\n    def far(self, a):\n        return a\n', 'b.py': 'from p import C\nC().far()\n', 'm.py': long(1), 'n.py': long(2), 'z.py': 'from p import C\nC.far = lambda self, *a: 1\n' };
  assert.deepEqual(certain(await open(files), files), []);
});

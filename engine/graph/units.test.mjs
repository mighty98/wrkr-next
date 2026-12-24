import assert from 'node:assert/strict';
import { test } from 'node:test';
import { load } from './load.mjs';
import { changedUnits, unitsOf } from './units.mjs';

const read = async (path, text) => (await load([{ path, text }])).mods[0];
const TS = "import { a, b as c } from './b';\nconst BASE = '/api';\nexport interface Order { id: string }\nexport class Shop {\n  open = true;\n  sell(x) { return x; }\n  close() { return a; }\n}\nexport function one(x) { return [1].map((y) => y + x); }\nstart(BASE);\n";

test('the pieces of a file, and which of them a change makes another one', async () => {
  const was = await read('a.ts', TS), changed = async (f) => changedUnits(was, await read('a.ts', f(TS))).sort();
  assert.deepEqual([...unitsOf(was).keys()].sort(), ['*', 'BASE', 'Order', 'Shop', 'Shop.close', 'Shop.sell', 'a', 'c', 'one']);
  assert.deepEqual(await changed((t) => `// a note\n\n${t.replace('{ return x; }', '{\n    return x; // same\n  }')}`), []);
  assert.deepEqual(await changed((t) => t.replace('y + x', 'y - 1')), ['one']);
  assert.deepEqual(await changed((t) => t.replace('return a;', 'return 1;')), ['Shop.close']);
  assert.deepEqual(await changed((t) => t.replace('id: string', 'id: number')), ['Order']);
  assert.deepEqual(await changed((t) => t.replace("b as c } from './b'", "b as c, d } from './b'").replace('/api', '/v2')), ['BASE', 'd']);
  assert.deepEqual(await changed((t) => t.replace('start(BASE)', 'stop(BASE)')), ['*']);
  assert.deepEqual(await changed((t) => t.replace('close()', 'shut()')), ['Shop', 'Shop.close', 'Shop.shut']);
  assert.equal(changedUnits(was, null).length, 9);
});

test('Python and Go have pieces too', async () => {
  const py = "from x import y\nK = 1\nclass V(Base):\n    a = 1\n    def get(self):\n        return K\ndef f():\n    return y\n", go = 'package a\ntype T struct { A int }\nfunc (t *T) Get() int { return t.A }\nfunc F() {}\nvar V = "a"\n';
  assert.deepEqual(changedUnits(await read('a.py', py), await read('a.py', py.replace('return K', 'return 2'))), ['V.get']);
  assert.deepEqual(changedUnits(await read('a.go', go), await read('a.go', go.replace('return t.A', 'return 0').replace('"a"', '"b"'))).sort(), ['T.Get', 'V']);
});

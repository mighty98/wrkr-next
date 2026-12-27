// Is a name not given by a CommonJS file? "No" only when nobody can have put it there in another way.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { openGraph } from './index.mjs';

/** What is said of the name `pay` of pay.js, and whether taking it in is called a mistake: the same with something blank in front of every file. */
const said = async (text, more = {}) => {
  const plain = await asked(text, more);
  for (const blank of ['\n', '  \n\t', '\uFEFF']) assert.deepEqual(await asked(blank + text, Object.fromEntries(Object.entries(more).map(([p, t]) => [p, blank + t]))), plain, JSON.stringify(blank) + text + JSON.stringify(more));
  return plain;
};
const asked = async (text, more) => {
  const files = { 'pay.js': text, 'shop.js': "const { pay } = require('./pay');\npay();\n", ...more };
  const g = await openGraph(Object.entries(files).map(([path, text]) => ({ path, text })));
  return [g.gives('pay.js', 'pay'), g.proofs('shop.js').loose.map((x) => x.name)];
};
const NO = [false, ['pay']], UNKNOWN = [null, []], YES = [true, []];

test('one object in one piece, and everybody only takes something out of it', async () => {
  assert.deepEqual(await said('module.exports = { tax: 1 };\n'), NO);
  assert.deepEqual(await said("function tax() {}\nclass Till { open() { this.pay = 1; } }\nmodule.exports = { tax, Till, 'all': 1, sum() { return 2; } };\n"), NO);
  assert.deepEqual(await said('module.exports = { tax: 1 };\n', { 'a.js': "const p = require('./pay');\np.tax;\np['tax'];\nrequire('./pay').tax;\nrequire('./pay');\n", 'b.mjs': "import p, { tax } from './pay.js';\nimport * as all from './pay.js';\nexport const t = p.tax + tax + all.default.tax;\nexport { tax as one } from './pay.js';\n" }), NO);
  assert.deepEqual(await said('module.exports = { pay() {} };\n'), YES);
  assert.deepEqual(await said('module.exports.pay = function () {};\n'), YES);
});

test('the file itself has the object in another way', async () => {
  for (const text of [
    'var self = module.exports = {};\nself.pay = function () {};\n',
    'const api = module.exports = { tax: 1 };\napi.pay = function () {};\n',
    'const e = module.exports;\ne.pay = function () {};\n',
    'module.exports = { tax: 1 };\nconst e = module.exports;\ne.pay = function () {};\n',
    "module.exports = {};\nfor (const n of ['pay']) module.exports[n] = () => n;\n",
    "const fs = require('fs');\nmodule.exports = {};\nfs.readdirSync(__dirname).forEach((f) => { module.exports[f] = require('./' + f); });\n",
    "module.exports = { ['pay']: 1 };\n",
    "module.exports = { ...require('./more') };\n",
    "module.exports = { tax: 1 };\nObject.assign(module.exports, require('shop-kit'));\n",
    'const { exports: out } = module;\nmodule.exports = { tax: 1 };\n',
    'module.exports = { start() { this.pay = 1; } };\n',
    'function start() { this.pay = 1; }\nmodule.exports = { start };\nmodule.exports.start();\n',
    'module.exports = { __proto__: base };\n',
    'const out = { tax: 1 };\nout.pay = 1;\nmodule.exports = out;\n',
    "module.exports = { tax: 1 };\neval('exports.pay = 1');\n",
    "module.exports = make();\n",
    "module.exports = require('./more');\n",
  ]) assert.deepEqual(await said(text), UNKNOWN, text);
});

test('somebody who takes it in has it in another way', async () => {
  for (const text of [
    "const p = require('./pay');\np.pay = () => {};\n",
    "const p = require('./pay');\nconst q = p;\nq.pay = () => {};\n",
    "const p = require('./pay');\nObject.assign(p, { pay() {} });\n",
    "mixin(require('./pay'));\n",
    "require('./pay').pay = () => {};\n",
    "const p = require('./pay');\np['p' + 'ay'] = 1;\n",
    "const p = require('./pay');\n[p.pay] = [1];\n",
    "const p = require('./pay');\nmodule.exports = { p };\n",
    "module.exports = require('./pay');\n",
    "import('./pay.js').then((p) => { p.default.pay = 1; });\n",
    "import p from './pay.js';\nextend(p);\n",
    "import * as all from './pay.js';\nconst p = all.default;\nextend(p);\n",
    "import { default as p } from './pay.js';\np.pay = 1;\n",
    "export { default } from './pay.js';\n",
    "export * as all from './pay.js';\n",
  ]) assert.deepEqual(await said('module.exports = { tax: 1 };\n', { 'more.js': text }), UNKNOWN, text);
});

test('a part of a page takes it in: what stands before its script counts', async () => {
  for (const [path, text] of [['a.svelte', "<p>Pay now</p>\n<script>\n  import p from './pay.js';\n  p.pay = () => {};\n</script>\n"], ['a.vue', "<template><p>Pay now</p></template>\n<script>\nconst p = require('./pay');\np.pay = () => {};\n</script>\n"]]) assert.deepEqual(await asked('module.exports = { tax: 1 };\n', { [path]: text }), UNKNOWN, path);
});

test('the object alone says what the file gives, not what else is written in it', async () => {
  const names = async (text) => { const g = await openGraph([{ path: 'pay.js', text }]); return [...g.given('pay.js')]; };
  assert.deepEqual(await asked('function pay() {}\nmodule.exports = { tax: 1 };\n', {}), NO);
  assert.deepEqual(await names('function pay() {}\nmodule.exports = { tax: () => 2, sum: 1 };\n'), ['tax', 'sum']);
  // (with `export` beside it the file gives more)
  assert.deepEqual(await asked('export function pay() {}\nmodule.exports = { tax: 1 };\n', {}), YES);
});

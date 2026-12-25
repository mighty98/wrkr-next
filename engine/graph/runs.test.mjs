import assert from 'node:assert/strict';
import { test } from 'node:test';
import { linesThatRun } from './runs.mjs';

const of = async (path, text) => [...await linesThatRun(path, text)].sort((a, b) => a - b);

test('a comment, a type, an empty line and a bracket cannot run', async () => {
  assert.deepEqual(await of('a.ts', `import type { Row } from './row';
// how many
interface Box {
  rows: Row[];
}

export type Many = Box[];
export const count = (box: Box) => {
  /* the rows
     of a box */
  return box.rows.length;
};
declare const VERSION: string;
export function first(
  box: Box,
): Row | null {
  return (box.rows[0] ?? null) as
    Row;
}
`), [8, 11, 14, 15, 17]);
});

test('text over several lines runs, and so does what an element of a page does', async () => {
  assert.deepEqual(await of('a.jsx', 'const a = `one\n\ntwo`;\nexport default () => (\n  <p>\n    hello\n  </p>\n);\n'), [1, 3, 4, 5, 6, 7]);
  assert.deepEqual((await of('a.vue', '<template>\n  <button @click="go">Go</button>\n</template>\n<script>\nexport default { methods: { go() { this.n++; } } };\n</script>\n<style>\nb { color: red; }\n</style>\n')).filter((n) => n > 6), []);
  assert.ok((await of('a.vue', '<template>\n  <button @click="go">Go</button>\n</template>\n')).includes(2));
});

test('other languages, and what is no code', async () => {
  assert.deepEqual(await of('a.py', '# note\nx = 1\n\ndef f():\n    return x\n'), [2, 4, 5]);
  assert.deepEqual(await of('a.go', 'package a\n\n// F does.\nfunc F() int {\n\treturn 1\n}\n'), [1, 4, 5]);
  assert.equal(await linesThatRun('a.css', 'b { color: red; }'), null);
});

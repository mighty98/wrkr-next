// Which way a condition went, held against what really happened, in node's own engine; bench/forks.mjs asks a browser the same.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chance, here } from './bench/forks.mjs';

for (const late of [false, true]) test(`a program by chance${late ? ' that waits' : ''}: what is said of a condition is what it was, and never more`, async () => {
  const e = await here();
  try { const { said, all } = await chance(e.run, Number(process.env.SEEDS ?? 300), late); if (process.env.WRKR_DEBUG) console.log(`${said} of ${all}`); assert.ok(said > all / 2, `it says most of it: ${said} of ${all}`); } finally { await e.close(); }
});

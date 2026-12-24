// How the field search tells types apart, the same in every run:
//   node --test engine/state/typing.test.mjs
// Two renders differ only in structure or in more app code than render
// noise (infer.js differs): renders of one world, a function or two apart,
// are the same page, so a candidate isn't "changing the page" by noise.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { differs } from './infer.js';

const m = (n, signature = 's', extra = []) => ({ signature, blocks: new Set([...Array.from({ length: n }, (_, i) => `b${i}`), ...extra]) });

test('renders a block or two apart are the same page; another structure or much more code is not', () => {
  assert.equal(differs(m(500), m(500, 's', ['x'])), false, 'one block of noise');
  assert.equal(differs(m(500), m(498)), false, 'two blocks fewer');
  assert.equal(differs(m(500), m(500, 't')), true, 'another accessibility structure');
  assert.equal(differs(m(500), m(500, 's', Array.from({ length: 40 }, (_, i) => `n${i}`))), true, '40 more functions');
});

// A list's element marker printed in quotes is the list shown as JSON text
// (as Vue shows a value it is handed: Vikunja's user name, ["zq1x"]), which
// explore.js doesn't take as evidence of a list; one shown as an element is.
import { createServer } from 'node:http';
import { Renderer } from './render.js';

test('a marker shown in quotes is recorded as printed (JSON); one shown as an element is not', async () => {
  const PAGE = `<!doctype html><html lang="en"><head><title>t</title></head><body><main>
    <p class="name">${JSON.stringify(['zq101x'], null, 2)}</p><ul><li>zq202x</li></ul></main></body></html>`;
  const server = createServer((req, res) => res.writeHead(200, { 'content-type': 'text/html' }).end(PAGE));
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const renderer = await new Renderer(`http://127.0.0.1:${server.address().port}/`, { concurrency: 1, log: () => {} }).start();
  try {
    const m = await renderer.render('/', { bodies: {}, storage: null });
    assert.equal(m.sinks.zq101x, 'text');
    assert.equal(m.printed.zq101x, true, 'printed as JSON');
    assert.equal(m.sinks.zq202x, 'text');
    assert.ok(!m.printed.zq202x, 'shown as an element');
  } finally {
    await renderer.close();
    server.close();
  }
});

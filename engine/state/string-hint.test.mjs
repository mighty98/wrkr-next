// A method only strings have, called on a field, types it text:
//   node --test engine/state/string-hint.test.mjs
// The page reads each item's color with .startsWith inside a try whose catch
// shows nothing: no candidate throws, none shows an error, so neither tells
// text from an object. An object "has fields" to the search (the app read
// one, startsWith) and won; Vikunja's projects' hex_color was typed so, and
// its pages showed "e.hex_color.startsWith is not a function" (curve 136).
// Now startsWith is a type hint (shape.js typeHint): the field is text, its
// candidates text, date or absent, and the swatch, which only a string
// starting with "#" draws, isn't what decides it.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtempSync, rmSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { typeHint, Shapes } from './shape.js';

process.env.WRKR_ROUTE_BUDGET_MS = '60000';
const { explore } = await import('./explore.js');

const APP = `const main = document.createElement('main');
document.body.append(main);
fetch('/api/projects').then((r) => r.json()).then((d) => {
  main.innerHTML = '<h1>Projects</h1><ul>' + d.items.map((p) => {
    let swatch = '';
    try { swatch = p.color.startsWith('#') ? '<i>colored</i>' : ''; } catch {}
    return '<li>' + p.title + swatch + '</li>';
  }).join('') + '</ul>';
});`;

test('typeHint: methods only strings or only numbers have', () => {
  for (const p of ['startsWith', 'endsWith', 'toUpperCase', 'toLowerCase', 'trim', 'padStart', 'split', 'replace', 'match', 'localeCompare', 'charAt', 'substring']) assert.equal(typeHint(p), 'string', p);
  for (const p of ['toFixed', 'toPrecision', 'toExponential']) assert.equal(typeHint(p), 'number', p);
  // (Shared with lists or every object: no type.)
  for (const p of ['length', 'slice', 'includes', 'indexOf', 'concat', 'at', 'toString', 'valueOf', 'toLocaleString', 'map', 'name']) assert.equal(typeHint(p), null, p);
});

// (Typed at the read itself: every render after it, in this world, has the
// text, not the marker object whose .startsWith threw. Vikunja's pass-0 base
// renders all ran before the search reached hex_color, gate 20261117-162705.)
test('a startsWith read types the unknown text in the world at once', () => {
  const s = new Shapes();
  const e = 'GET 127.0.0.1:1/api/projects';
  s.get(e);
  assert.ok(s.record(`${e}||items`));
  assert.ok(s.record(`${e}|items|@array`));
  assert.ok(s.record(`${e}|items[]|hex_color`));
  assert.ok(s.record(`${e}|items[].hex_color|startsWith`));
  const v = s.body(e).items[0].hex_color;
  assert.equal(typeof v, 'string', JSON.stringify(s.body(e)));
  assert.equal(s.hints.get(`${e}|items[].hex_color`), 'string');
  assert.equal(s.fields.get(`${e}|items[].hex_color`).evidence, 'none');
  assert.ok(s.record(`${e}|items[]|position`));
  assert.ok(s.record(`${e}|items[].position|toFixed`));
  assert.equal(typeof s.body(e).items[0].position, 'number');
  // (A method strings share with lists says nothing: the unknown stays one.)
  assert.ok(s.record(`${e}|items[]|name`));
  assert.equal(s.record(`${e}|items[].name|slice`), false);
  assert.deepEqual(s.body(e).items[0].name, { __wrkrp: 1 });
});

// (A library's calls of startsWith on unknowns at two paths make it the
// library's protocol (explore.js confirmLibraryReads rejects "*|startsWith"):
// the app's own call still types its field, slot 148.)
test('a type hint is no field: a rejected startsWith still types', () => {
  const s = new Shapes();
  const e = 'GET 127.0.0.1:1/api/projects';
  s.get(e);
  s.record(`${e}||items`); s.record(`${e}|items|@array`); s.record(`${e}|items[]|hex_color`);
  s.rejected.add('*|startsWith');
  assert.ok(s.record(`${e}|items[].hex_color|startsWith`));
  assert.equal(typeof s.body(e).items[0].hex_color, 'string');
  // (Rejected, a read that is no hint is still no field.)
  s.rejected.add('*|__v_skip');
  assert.equal(s.record(`${e}|items[]|__v_skip`), false);
});

test('a field the page calls startsWith on is text, though nothing throws or shows an error', { timeout: 900_000 }, async () => {
  const server = createServer((req, res) => {
    const path = new URL(req.url, 'http://x').pathname;
    if (path === '/app.js') return res.writeHead(200, { 'content-type': 'text/javascript' }).end(APP);
    if (path.startsWith('/api/')) return res.writeHead(404).end();
    res.writeHead(200, { 'content-type': 'text/html' }).end('<!doctype html><html lang="en"><head><title>t</title></head><body><script src="/app.js"></script></body></html>');
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const out = mkdtempSync(join(tmpdir(), 'wrkr-string-hint-'));
  try {
    await explore(`http://127.0.0.1:${server.address().port}/`, { maxRoutes: 1, outDir: out, log: () => {} });
    const { types } = JSON.parse(readFileSync(join(out, 'states.json'), 'utf8'));
    const key = Object.keys(types).find((k) => k.endsWith('/api/projects|items[].color'));
    assert.ok(key, Object.keys(types).join('\n'));
    assert.ok(['text', 'date'].includes(types[key].type), JSON.stringify(types[key]));
  } finally {
    server.close();
    rmSync(out, { recursive: true, force: true });
  }
});

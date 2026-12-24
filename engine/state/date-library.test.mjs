// A value handed to a date library is a date, on a local app (no network):
//   node --test engine/state/date-library.test.mjs
// The app formats an order's date the way dayjs does: it first asks whether
// the value is already one of its objects (value.$isDayjsObject), then
// parses it. Read on an unknown, that check looked like the app reading an
// object's fields, and the order showed "Invalid Date" (refine). The date
// must be typed a date and the page show one.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtempSync, rmSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { explore } from './explore.js';

const APP = `function format(x) {
  if (x && x.$isDayjsObject) return x.format('DD.MM.YYYY');
  const d = new Date(typeof x === 'object' && x && x.clone ? NaN : x);
  return isNaN(d) ? 'Invalid Date' : d.toISOString().slice(0, 10);
}
fetch('/api/order').then((r) => r.json()).then((o) => {
  const main = document.createElement('main');
  main.innerHTML = '<h1>Order received</h1><p>Order date: ' + format(o.createdAt) + '</p>';
  document.body.append(main);
});`;

test('a value a date library checks for its brand is typed a date, and the page shows a date', async () => {
  const server = createServer((req, res) => {
    const path = new URL(req.url, 'http://x').pathname;
    if (path === '/app.js') return res.writeHead(200, { 'content-type': 'text/javascript' }).end(APP);
    if (path.startsWith('/api/')) return res.writeHead(404).end();
    res.writeHead(200, { 'content-type': 'text/html' }).end('<!doctype html><html lang="en"><head><title>t</title></head><body><script src="/app.js"></script></body></html>');
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const out = mkdtempSync(join(tmpdir(), 'wrkr-date-'));
  try {
    await explore(`http://127.0.0.1:${server.address().port}/`, { maxRoutes: 1, outDir: out, log: () => {} });
    const { types, states } = JSON.parse(readFileSync(join(out, 'states.json'), 'utf8'));
    const created = Object.entries(types).find(([k]) => k.endsWith('/api/order|createdAt'))?.[1];
    assert.equal(created?.type, 'date', JSON.stringify(Object.keys(types)));
    assert.match(created.evidence, /date library/);
    const base = states.find((s) => !s.variant);
    assert.doesNotMatch(base.screen, /Invalid Date/, base.screen);
  } finally {
    server.close();
    rmSync(out, { recursive: true, force: true });
  }
});

// (A guard for the contract and the date rule together. With a contract that declares the date as an object of the library's own
// type, Vikunja's `expires_at: Dayjs`: the library's reads still say it is a
// date. Without the date rule (the contract run at 91b665d predates it), it was {$isDayjsObject, clone} and dayjs
// threw "e.clone is not a function".)
test('a date library\'s brand check wins over a contract that declares the date as the library\'s object', async () => {
  const server = createServer((req, res) => {
    const path = new URL(req.url, 'http://x').pathname;
    if (path === '/app.js') return res.writeHead(200, { 'content-type': 'text/javascript' }).end(APP);
    if (path.startsWith('/api/')) return res.writeHead(404).end();
    res.writeHead(200, { 'content-type': 'text/html' }).end('<!doctype html><html lang="en"><head><title>t</title></head><body><script src="/app.js"></script></body></html>');
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const out = mkdtempSync(join(tmpdir(), 'wrkr-date-'));
  const contract = {
    stored: () => null,
    field: (endpoint, path) => (path === 'createdAt' ? { type: 'object', fields: ['$isDayjsObject', 'clone'], value: {}, evidence: 'declared Dayjs in the app\'s types' } : null),
  };
  try {
    await explore(`http://127.0.0.1:${server.address().port}/`, { maxRoutes: 1, outDir: out, log: () => {}, contract });
    const { types, states } = JSON.parse(readFileSync(join(out, 'states.json'), 'utf8'));
    const created = Object.entries(types).find(([k]) => k.endsWith('/api/order|createdAt'))?.[1];
    assert.equal(created?.type, 'date', JSON.stringify(types));
    const base = states.find((s) => !s.variant);
    assert.doesNotMatch(base.screen, /Invalid Date|clone is not a function/, base.screen);
  } finally {
    server.close();
    rmSync(out, { recursive: true, force: true });
  }
});

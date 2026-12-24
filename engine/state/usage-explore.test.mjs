// Fields typed by how the app's code uses them, on a local app (no network):
//   node --test engine/state/usage-explore.test.mjs
// The app loads every page of a list until the page number reaches
// total_pages (Vikunja's fetchAllPages), maps over items, and shows each
// item's date with new Date(). Those fields are typed from their read sites
// (number, date) or seen used (items: spread and mapped, a list), never by
// markers: a marker in total_pages never ends the loop, one in items crashes
// .map. Nothing is repaired, and no page cap is needed. A field the page
// only shows (name) is still typed by where its marker lands.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtempSync, rmSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
// (Without the page cap: the types alone end the loop.)
process.env.WRKR_MAX_PAGES = 'Infinity';
const { explore } = await import('./explore.js');

const APP = `async function all(load) {
  const out = [];
  for (let n = 1; ; n++) {
    const r = await load(n);
    out.push(...(r.items ?? []));
    if (n >= (r.total_pages ?? 1)) return out;
  }
}
all((n) => fetch('/api/items?page=' + n).then((x) => x.json())).then((items) => {
  const main = document.createElement('main');
  main.innerHTML = '<h1>Items</h1><ul>' + items.map((it) => '<li>' + it.name + ' <time>' + new Date(it.created).toLocaleDateString('en') + '</time></li>').join('') + '</ul>';
  document.body.append(main);
});`;

test('fields the code uses as a number, a list and a date are typed so, without markers or repair', async () => {
  const server = createServer((req, res) => {
    const path = new URL(req.url, 'http://x').pathname;
    if (path === '/app.js') return res.writeHead(200, { 'content-type': 'text/javascript' }).end(APP);
    if (path.startsWith('/api/')) return res.writeHead(404).end();
    res.writeHead(200, { 'content-type': 'text/html' }).end('<!doctype html><html lang="en"><head><title>t</title></head><body><script src="/app.js"></script></body></html>');
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const out = mkdtempSync(join(tmpdir(), 'wrkr-usage-'));
  const lines = [];
  try {
    await explore(`http://127.0.0.1:${server.address().port}/`, { maxRoutes: 1, outDir: out, log: (l) => lines.push(String(l)) });
    const { types, renders, endpoints } = JSON.parse(readFileSync(join(out, 'states.json'), 'utf8'));
    const field = (path) => Object.entries(types).find(([k]) => k.endsWith(`/api/items|${path}`))?.[1];
    assert.equal(field('total_pages')?.type, 'number', JSON.stringify(types));
    assert.match(field('total_pages').evidence, /^used as a number in app code/);
    // (items: the probe sees the app spread and map it, a list before it is ever an open field.)
    const body = Object.entries(endpoints).find(([k]) => k.endsWith('/api/items'))?.[1];
    assert.ok(Array.isArray(body?.items), `items is a list: ${JSON.stringify(body)}`);
    assert.equal(field('items[].created')?.type, 'date');
    assert.match(field('items[].created').evidence, /^used as a date in app code/);
    assert.equal(field('items[].name')?.type, 'text', 'shown text is still typed by its marker');
    assert.ok(!lines.some((l) => /repaired/.test(l)), `nothing repaired:\n${lines.filter((l) => /repair/.test(l)).join('\n')}`);
    assert.equal(renders.retried, 0, 'every render went idle');
  } finally {
    server.close();
    rmSync(out, { recursive: true, force: true });
  }
});

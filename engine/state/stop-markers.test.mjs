// A search stopped early leaves no unknown printed, on a local app (no network):
//   node --test engine/state/stop-markers.test.mjs
// The field-ordered stop ends a search after STALE_BATCHES batches of fields
// that reached nothing new (here 1). Fields the search never reached, opened
// by what it decided (a list's elements once it is a list), were still the
// engine's unknowns, printed "[object Object]" (realworld's signed-out
// profile: its articles' titles and authors), and the state was rejected as
// garbage. They get their markers, typed where they land, as fields do
// before a search.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtempSync, rmSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

process.env.WRKR_STALE_BATCHES = '1';
process.env.WRKR_ROUTE_BUDGET_MS = '60000';
const { explore } = await import('./explore.js');

const LOGIC = Array.from({ length: 12 }, (_, i) => `b${String(i).padStart(2, '0')}`);
const APP = `fetch('/api/feed').then((r) => r.json()).then((d) => {
  const main = document.createElement('main');
  let html = '<h1>Feed</h1>', n = 0;
  // (A list only a search finds: nothing reads into it until it is one.)
  if (Array.isArray(d.articles)) for (const a of d.articles) html += '<article><h2>' + a.title + '</h2><p>by ' + a.author.name + '</p></article>';
  // (Read in logic, changing nothing: the next batches, stale, and the search stops.)
  ${LOGIC.map((x) => `if (d.${x}) n++;`).join(' ')}
  main.innerHTML = html;
  document.body.append(main);
});`;

test('a search stopped early: fields it never reached get their markers, no unknown is printed', async () => {
  const server = createServer((req, res) => {
    const path = new URL(req.url, 'http://x').pathname;
    if (path === '/app.js') return res.writeHead(200, { 'content-type': 'text/javascript' }).end(APP);
    if (path.startsWith('/api/')) return res.writeHead(404).end();
    res.writeHead(200, { 'content-type': 'text/html' }).end('<!doctype html><html lang="en"><head><title>t</title></head><body><script src="/app.js"></script></body></html>');
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const out = mkdtempSync(join(tmpdir(), 'wrkr-stop-'));
  const lines = [];
  try {
    await explore(`http://127.0.0.1:${server.address().port}/`, { maxRoutes: 1, outDir: out, log: (l) => lines.push(String(l)) });
    assert.ok(lines.some((l) => /search stopped/.test(l)), `the search stopped early:\n${lines.join('\n')}`);
    const { states } = JSON.parse(readFileSync(join(out, 'states.json'), 'utf8'));
    const base = states.find((s) => !s.variant);
    assert.ok(base, 'a base state is kept');
    assert.doesNotMatch(base.screen, /\[object Object\]/, base.screen);
  } finally {
    server.close();
    rmSync(out, { recursive: true, force: true });
  }
});

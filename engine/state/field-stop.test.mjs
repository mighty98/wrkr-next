// A search stops by fields in a fixed order, the same in every run, on a
// local app (no network):
//   node --test engine/state/field-stop.test.mjs
// The app reads 40 fields: the first 4 (in key order) each run code of their
// own when set, the rest change nothing. Each render waits a random time
// before showing the page, so renders finish in another order every run.
// With batches of 4 fields and a stop after 2 batches that reach nothing new,
// two runs stop at the same field: the same fields typed, the same types, and
// the last fields never searched.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtempSync, rmSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

process.env.WRKR_FIELD_BATCH = '4';
process.env.WRKR_STALE_BATCHES = '2';
const { explore } = await import('./explore.js');

const pad = (i) => String(i).padStart(2, '0');
const FIELDS = Array.from({ length: 40 }, (_, i) => `f${pad(i)}`);
const APP = `${FIELDS.slice(0, 4).map((f) => `function show_${f}(main) { main.insertAdjacentHTML('beforeend', '<section><h2>${f}</h2><p>on</p></section>'); }`).join('\n')}
fetch('/api/item').then((r) => r.json()).then((d) => setTimeout(() => {
  const main = document.createElement('main');
  main.innerHTML = '<h1>Item</h1>';
  ${FIELDS.slice(0, 4).map((f) => `if (d.${f} === true) show_${f}(main);`).join('\n  ')}
  // (Read in logic, changing nothing.)
  let n = 0;
  ${FIELDS.slice(4).map((f) => `if (d.${f}) n++;`).join(' ')}
  document.body.append(main);
}, Math.random() * 300));`;

async function run() {
  const server = createServer((req, res) => {
    const path = new URL(req.url, 'http://x').pathname;
    if (path === '/app.js') return res.writeHead(200, { 'content-type': 'text/javascript' }).end(APP);
    if (path.startsWith('/api/')) return res.writeHead(404).end();
    res.writeHead(200, { 'content-type': 'text/html' }).end('<!doctype html><html lang="en"><head><title>t</title></head><body><script src="/app.js"></script></body></html>');
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const out = mkdtempSync(join(tmpdir(), 'wrkr-fieldstop-'));
  try {
    await explore(`http://127.0.0.1:${server.address().port}/`, { maxRoutes: 1, outDir: out, log: () => {} });
    return JSON.parse(readFileSync(join(out, 'states.json'), 'utf8'));
  } finally {
    server.close();
    rmSync(out, { recursive: true, force: true });
  }
}

test('two runs whose renders finish in different orders stop the search at the same field', async () => {
  const [a, b] = [await run(), await run()];
  const typed = (r) => Object.fromEntries(Object.entries(r.types).filter(([k]) => k.includes('/api/item|')).map(([k, t]) => [k.split('|')[1], t.type]).sort());
  for (const r of [a, b]) assert.ok((r.searchStopped ?? []).some((s) => /batches of 4 fields in a row/.test(s.why)), JSON.stringify(r.searchStopped));
  assert.deepEqual(typed(b), typed(a), 'the same fields typed, the same types');
  assert.ok(!('f39' in typed(a)), `the last fields were never searched: ${Object.keys(typed(a)).join(' ')}`);
});

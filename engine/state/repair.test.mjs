// Repairing a page has a budget, on a local app (no network):
//   node --test engine/state/repair.test.mjs
// A page that throws whatever its data holds can't be repaired: every
// field is tried with every value of another kind (here 40 fields x 7
// values). That stops at the repair budget (here 20 tries), says so, and
// the route goes on.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

process.env.WRKR_REPAIR_TRIES = '20';
// (A time ceiling far off: the tries are what stop it.)
process.env.WRKR_ROUTE_BUDGET_MS = '60000';
const { explore } = await import('./explore.js');

const FIELDS = Array.from({ length: 40 }, (_, i) => `f${i}`);
const APP = `fetch('/api/item').then((r) => r.json()).then((d) => {
  const main = document.createElement('main');
  main.textContent = ${FIELDS.map((f) => `d.${f}`).join(" + ' ' + ")};
  document.body.append(main);
  setTimeout(() => { throw new Error('this page always throws'); });
});`;
const FILES = {
  '/': ['text/html', '<!doctype html><html lang="en"><head><title>t</title></head><body><script src="/app.js"></script></body></html>'],
  '/app.js': ['text/javascript', APP],
  '/api/item': ['application/json', JSON.stringify(Object.fromEntries(FIELDS.map((f) => [f, f])))],
};

test('a page no field fixes is repaired only until the repair budget, then the route goes on', async () => {
  const server = createServer((req, res) => {
    const f = FILES[new URL(req.url, 'http://x').pathname];
    if (!f) { res.writeHead(404).end(); return; }
    res.writeHead(200, { 'content-type': f[0] }).end(f[1]);
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const out = mkdtempSync(join(tmpdir(), 'wrkr-repair-'));
  const lines = [];
  try {
    const t = Date.now();
    await explore(`http://127.0.0.1:${server.address().port}/`, { maxRoutes: 1, outDir: out, log: (l) => lines.push(String(l)) });
    const seconds = (Date.now() - t) / 1000;
    assert.ok(lines.some((l) => /repair stopped, its budget spent \(20 tries/.test(l)), `repair said it stopped:\n${lines.filter((l) => /repair|throw/.test(l)).join('\n')}`);
    // (Unbounded: 280 tries, many minutes; bounded: 20, plus the route's search and a browser start.
    // A loose bound: a busy machine, other runs beside this one, slows every render.)
    assert.ok(seconds < 180, `explored in ${seconds} s`);
  } finally {
    server.close();
    rmSync(out, { recursive: true, force: true });
  }
});

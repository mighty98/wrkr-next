// Repairing a page stops once the same throw survives, on a local app (no network):
//   node --test engine/state/repair-same.test.mjs
// A page that throws whatever its data holds: every field tried with every
// value of another kind (40 fields x 7 values) would take the whole repair
// budget (300 tries). 24 tries in a row, in field order, that leave exactly
// the same throw stop it (Mealie's / threw the same TypeError on every try).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// (The default repair budget, 300 tries; a time ceiling far off.)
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

test('a page no field fixes stops being repaired after 24 tries in a row leave the same throw', { timeout: 600_000 }, async () => {
  const server = createServer((req, res) => {
    const f = FILES[new URL(req.url, 'http://x').pathname];
    if (!f) { res.writeHead(404).end(); return; }
    res.writeHead(200, { 'content-type': f[0] }).end(f[1]);
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const out = mkdtempSync(join(tmpdir(), 'wrkr-repair-same-'));
  const lines = [];
  try {
    await explore(`http://127.0.0.1:${server.address().port}/`, { maxRoutes: 1, outDir: out, log: (l) => lines.push(String(l)) });
    assert.ok(lines.some((l) => /repair stopped, \d+ tries in a row left the same throw/.test(l)), lines.filter((l) => /repair|throw/.test(l)).join('\n'));
  } finally {
    server.close();
    rmSync(out, { recursive: true, force: true });
  }
});

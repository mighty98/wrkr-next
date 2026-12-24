// The engine's browser shows a page the same on every machine: its timezone
// and locale are fixed (UTC, en-US), not the host's, on a local app (no
// network):
//   node --test engine/state/timezone.test.mjs
// A server-rendered page formats a time on the server (in UTC, as hosts
// render) and the client formats it again when it hydrates; React throws when
// the two differ (#425, then #422), so on a laptop in India every render of
// refine's /orders/1 threw, and on a UTC cloud runner none did. Here the
// machine is set to IST, and the page throws as React does when its client
// time differs from the server's.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

process.env.TZ = 'Asia/Kolkata';
process.env.WRKR_ROUTE_BUDGET_MS = '60000';
const { explore } = await import('./explore.js');

const AT = '2026-10-06T14:12:00.000Z';
const time = (d) => `${String(d.getUTCHours()).padStart(2, '0')}:${String(d.getUTCMinutes()).padStart(2, '0')}`;
const APP = `const d = new Date(${JSON.stringify(AT)});
const local = d.toLocaleTimeString('en-US', { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
const shown = document.querySelector('time').textContent;
if (local !== shown) throw new Error('Text content does not match server-rendered HTML: ' + shown + ' vs ' + local);
document.querySelector('p').textContent = 'Hydrated on ' + navigator.language;`;
const PAGE = `<!doctype html><html lang="en"><head><title>Order</title></head><body><main><h1>Order received</h1><p>Order date</p><time>${time(new Date(AT))}</time></main><script src="/app.js"></script></body></html>`;

test('a page hydrated in the browser formats times as the server did: the browser is in UTC whatever the machine', async () => {
  const server = createServer((req, res) => {
    if (req.url === '/app.js') return res.writeHead(200, { 'content-type': 'text/javascript' }).end(APP);
    res.writeHead(200, { 'content-type': 'text/html' }).end(PAGE);
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const out = mkdtempSync(join(tmpdir(), 'wrkr-tz-'));
  try {
    await explore(`http://127.0.0.1:${server.address().port}/`, { maxRoutes: 1, outDir: out, log: () => {} });
    const { states } = JSON.parse(readFileSync(join(out, 'states.json'), 'utf8'));
    const base = states.find((s) => !s.variant);
    assert.ok(base, 'the page is kept');
    assert.equal(base.threw, undefined, `the page threw: ${base.threw}`);
    assert.match(base.screen ?? base.text, /Hydrated on en-US/);
  } finally {
    server.close();
    rmSync(out, { recursive: true, force: true });
  }
});

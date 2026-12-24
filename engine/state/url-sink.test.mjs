// Fields the app builds addresses from are typed by where they sit in the
// address (a browser: run it under the heavy-job lock):
//   node --test engine/state/url-sink.test.mjs
// The app makes its workspace's address from a subdomain
// (`https://${subdomain}.example.com`, as Twenty does) and its logo's from a
// whole URL. Typed as text, "Lorem ipsum dolor 1" there is "Failed to
// construct 'URL'" (Twenty signed in, slot 49). Read from the code, through
// new URL(): the subdomain is a host, the logo a URL, and the page renders.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

process.env.WRKR_ROUTE_BUDGET_MS ??= '60000';

// (Each address built in a function of its own, as an app's helpers are:
// the search goes on while typing a field reaches new code.)
const APP = `function home(ws) { return new URL('https://' + ws.subdomain + '.example.com/home').hostname; }
function logo(ws) { return new URL(ws.logo).href; }
function title(ws) { return '<h1>' + ws.name + '</h1>'; }
fetch('/api/workspace').then((r) => r.json()).then((ws) => {
  const at = home(ws);
  const src = logo(ws);
  document.body.innerHTML = '<main>' + title(ws) + '<p>Home: ' + at + '</p><img alt="logo" src="' + src + '"></main>';
});`;

test('a field built into an address is typed as its host or a URL, and the page renders', { timeout: 600_000 }, async () => {
  const server = createServer((req, res) => {
    const path = new URL(req.url, 'http://x').pathname;
    if (path === '/app.js') return res.writeHead(200, { 'content-type': 'text/javascript' }).end(APP);
    if (path.startsWith('/api/')) return res.writeHead(404).end();
    res.writeHead(200, { 'content-type': 'text/html' }).end('<!doctype html><html lang="en"><head><title>u</title></head><body><script src="/app.js"></script></body></html>');
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const out = mkdtempSync(join(tmpdir(), 'wrkr-url-'));
  const { explore } = await import('./explore.js');
  try {
    await explore(`http://127.0.0.1:${server.address().port}/`, { maxRoutes: 1, outDir: out, log: (l) => { if (process.env.SHOW) console.log(l); } });
    const r = JSON.parse(readFileSync(join(out, 'states.json'), 'utf8'));
    if (process.env.SHOW) for (const s of r.states) console.log(`  ${s.variant ?? 'base'} ${JSON.stringify(s.errors)} | ${(s.text ?? '').slice(0, 80)}`);
    const type = (p) => Object.entries(r.types).find(([k]) => k.endsWith(`/api/workspace|${p}`))?.[1]?.type;
    assert.deepEqual([type('subdomain'), type('logo')], ['host', 'url'], 'the subdomain a host, the logo a URL');
    assert.ok(r.states.some((s) => !s.errors?.length && /Home: acme\.example\.com/.test(s.text ?? '')), 'the page renders, clean, with the address built');
  } finally {
    server.close();
    rmSync(out, { recursive: true, force: true });
  }
});

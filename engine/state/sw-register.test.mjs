// An app that registers a service worker at start, served from 127.0.0.1
// with none there to register (a pinned local copy of Vikunja: "Failed to
// register a ServiceWorker" on every page, 0 of 60): the registration
// failing is no throw of the page's, and its pages are kept. The app awaits
// the registration as a PWA plugin's code does, so a rejection would stop it:
//   node --test engine/state/sw-register.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtempSync, rmSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

process.env.WRKR_BREADTH = '1';
process.env.WRKR_ROUTE_BUDGET_MS = '30000';
const { explore } = await import('./explore.js');

const APP = `
(async () => {
  const reg = await navigator.serviceWorker.register('/sw.js');
  const main = document.createElement('main'); document.body.append(main);
  const nav = '<a href="/a">a</a> <a href="/b">b</a>';
  main.innerHTML = '<h1>Page ' + location.pathname + '</h1><p>' + (reg.active ? 'offline ready' : 'online') + '</p><nav>' + nav + '</nav>';
})();`;

test('a service worker that fails to register is no throw: the pages are kept', { timeout: 600_000 }, async () => {
  const server = createServer((req, res) => {
    if (req.url === '/app.js') return res.writeHead(200, { 'content-type': 'text/javascript' }).end(APP);
    if (req.url === '/sw.js') return res.writeHead(404).end();
    res.writeHead(200, { 'content-type': 'text/html' }).end('<!doctype html><html lang="en"><head><title>t</title></head><body><script src="/app.js"></script></body></html>');
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const out = mkdtempSync(join(tmpdir(), 'wrkr-sw-'));
  const lines = [];
  try {
    await explore(`http://127.0.0.1:${server.address().port}/`, { maxRoutes: 3, outDir: out, log: (l) => lines.push(String(l)) });
    const { states } = JSON.parse(readFileSync(join(out, 'states.json'), 'utf8'));
    const said = lines.filter((l) => /ServiceWorker|not kept|^route/.test(l)).join('\n');
    assert.ok(!lines.some((l) => /Failed to register a ServiceWorker/.test(l)), `no page throws on the registration:\n${said}`);
    assert.ok(['/', '/a', '/b'].every((r) => states.some((s) => s.route === r && /Page \//.test(s.text ?? ''))), `each page kept:\n${said}\n${states.map((s) => s.route).join(' ')}`);
  } finally {
    server.close();
    rmSync(out, { recursive: true, force: true });
  }
});

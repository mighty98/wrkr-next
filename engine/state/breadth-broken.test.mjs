// Breadth first: a base render that shows an error is learned in pass 0b, as one that throws is:
//   node --test engine/state/breadth-broken.test.mjs
// Each route /r0../r3 draws its own frame, then a shared payload's items; an
// error drawing them is caught and shown where the items go (as Vue's
// errorHandler does: the page throws nothing, its structure the same). In the
// start page's world the payload is unknown, so every route's base render
// shows "Error Cannot read properties of undefined" and is kept, the first
// of its pass. Kept and not thrown, it was never learned: Vikunja's 33 routes
// shown with "e.hex_color.startsWith is not a function" (curve 136). Now:
//   - a base render the scorer calls broken (brokenReason) is learned;
//   - the payload is shared: once one route learned it the others are clean
//     rendered again in that world, without a search of their own;
//   - a clean render is kept when its pass's states are all broken, though
//     its structure and code are the broken one's (curve 139: 13 routes
//     clean in pass 0b, dropped as nothing new, reached only broken).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtempSync, rmSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

process.env.WRKR_BREADTH = '1';
process.env.WRKR_ROUTE_BUDGET_MS = '60000';
const { explore } = await import('./explore.js');
const { brokenReason } = await import('../static/coverage-from-run.mjs');

const ROUTES = ['r0', 'r1', 'r2', 'r3'];
const APP = `const main = document.createElement('main');
document.body.append(main);
const page = location.pathname.slice(1);
if (!page) fetch('/api/home').then((r) => r.json()).then((d) => { main.innerHTML = '<h1>' + d.title + '</h1><ul>' + ${JSON.stringify(ROUTES)}.map((r) => '<li><a href="/' + r + '">' + r + '</a></li>').join('') + '</ul>'; });
else {
  // (Each page a frame of its own: a structure of its own, kept.)
  const frame = {
    r0: '<h1>Overview of every project here</h1><p>Projects</p><section></section>',
    r1: '<h1>Archive of finished projects</h1><table><tr><th>Project</th></tr></table><section></section>',
    r2: '<h1>Settings for your projects</h1><form><label>Name <input></label></form><section></section>',
    r3: '<h1>Shared projects with your team</h1><nav><a href="/">Home</a></nav><section></section>',
  }[page];
  main.innerHTML = frame;
  fetch('/api/projects').then((r) => r.json()).then((d) => {
    // (The error shown where the page's items go, the page's structure the
    // same either way: only what it says tells a broken render from a clean one.)
    let shown;
    try { shown = d.items.map((p) => p.title.toUpperCase()).join(', '); } catch (e) { shown = 'Error ' + e.message; }
    main.querySelector('section').innerHTML = '<p>' + shown + '</p>';
  });
}`;

test('a base render that shows an error is learned in pass 0b; the others clean in the world it learned', { timeout: 900_000 }, async () => {
  const server = createServer((req, res) => {
    const path = new URL(req.url, 'http://x').pathname;
    if (path === '/app.js') return res.writeHead(200, { 'content-type': 'text/javascript' }).end(APP);
    if (path.startsWith('/api/')) return res.writeHead(404).end();
    res.writeHead(200, { 'content-type': 'text/html' }).end('<!doctype html><html lang="en"><head><title>t</title></head><body><script src="/app.js"></script></body></html>');
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const out = mkdtempSync(join(tmpdir(), 'wrkr-breadth-broken-'));
  const lines = [];
  try {
    await explore(`http://127.0.0.1:${server.address().port}/`, { maxRoutes: 5, outDir: out, log: (l) => lines.push(String(l)) });
    const log = lines.join('\n');
    // (Every route's base shows the error: learned in step 2, not set aside as kept.)
    assert.match(log, /pass 0b \/r\d \(broken: rendered with an error/, log.slice(-2500));
    // (After pass 0, before any route in depth: each route has a clean state.)
    const at0b = JSON.parse(readFileSync(join(out, 'states-pass0b.json'), 'utf8'));
    for (const r of ROUTES) {
      const mine = at0b.states.filter((s) => s.route === `/${r}`);
      assert.ok(mine.some((s) => !brokenReason(s)), `/${r} has a clean state after pass 0b: ${mine.map((s) => brokenReason(s)).join(' | ')}\n${log.slice(-2500)}`);
    }
    // (The payload is shared: a route after the first is clean in the world it learned, no search of its own.)
    assert.match(log, /pass 0b \/r\d \(broken: [^\n]*\): clean in the world learned since/, log.slice(-2500));
  } finally {
    server.close();
    rmSync(out, { recursive: true, force: true });
  }
});

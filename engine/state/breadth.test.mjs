// Breadth first: every route gets a base render before any is explored in depth, on a local app (no network):
//   node --test engine/state/breadth.test.mjs
// WRKR_BREADTH: once the start page is learned, each route queued (here the
// start page's links /r0../r5, each a page of its own data) is learned (its
// search, no repair, no variants); states.json is written then, so a run its
// time limit stops still has every route. The start page is learned only as far as
// pass 0 needs (its world, session, links): its repair and variants come in
// the depth phase, with the other routes' passes, fewest states first.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtempSync, rmSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

process.env.WRKR_BREADTH = '1';
process.env.WRKR_ROUTE_BUDGET_MS = '60000';
const { explore } = await import('./explore.js');

const ROUTES = ['r0', 'r1', 'r2', 'r3', 'r4', 'r5'];
const APP = `const main = document.createElement('main');
document.body.append(main);
const page = location.pathname.slice(1);
if (!page) fetch('/api/home').then((r) => r.json()).then((d) => { main.innerHTML = '<h1>' + d.title + '</h1><ul>' + ${JSON.stringify(ROUTES)}.map((r) => '<li><a href="/' + r + '">' + r + '</a></li>').join('') + '</ul>'; });
else fetch('/api/' + page).then((r) => r.json()).then((d) => {
  // (Each page a structure of its own, as an app's pages are: a render that repeats one already kept is no state.)
  const names = d.items.map((i) => i.name);
  const body = {
    r0: () => '<p>' + names.join(', ') + '</p>',
    r1: () => '<ul>' + names.map((n) => '<li>' + n + '</li>').join('') + '</ul>',
    r2: () => '<table><tr><th>name</th></tr>' + names.map((n) => '<tr><td>' + n + '</td></tr>').join('') + '</table>',
    r3: () => '<nav><a href="/">' + names[0] + '</a></nav>',
    r4: () => '<form><label>' + names[0] + ' <input></label><button>Go</button></form>',
    r5: () => '<article><h2>' + names[0] + '</h2><blockquote>' + names.join(' ') + '</blockquote></article>',
  }[page];
  main.innerHTML = '<h1>' + d.title + '</h1>' + body();
});`;

test('every route has a base render, and states.json, before any route is explored in depth', { timeout: 900_000 }, async () => {
  const server = createServer((req, res) => {
    const path = new URL(req.url, 'http://x').pathname;
    if (path === '/app.js') return res.writeHead(200, { 'content-type': 'text/javascript' }).end(APP);
    if (path.startsWith('/api/')) return res.writeHead(404).end();
    res.writeHead(200, { 'content-type': 'text/html' }).end('<!doctype html><html lang="en"><head><title>t</title></head><body><script src="/app.js"></script></body></html>');
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const out = mkdtempSync(join(tmpdir(), 'wrkr-breadth-'));
  const lines = [];
  let atPass0 = null;
  try {
    await explore(`http://127.0.0.1:${server.address().port}/`, {
      maxRoutes: 7, outDir: out,
      log: (l) => {
        lines.push(String(l));
        // (What states.json holds the moment pass 0 ends: its second step, the routes learned.)
        if (/^pass 0b:/.test(l)) atPass0 = JSON.parse(readFileSync(join(out, 'states.json'), 'utf8'));
      },
    });
    const log = lines.join('\n');
    // (Step 1 renders each route in the start page's world: their own payloads 404, they throw; step 2 learns them.)
    assert.match(log, /pass 0: 6 routes, a base render each signed out and in: \d+ states kept, .* 6 route passes to learn/, log.slice(-1500));
    assert.match(log, /pass 0b: 6 route passes learned \(at most \d+ renders each\): \d+ states kept/, log.slice(-1500));
    assert.ok(JSON.parse(readFileSync(join(out, 'states-pass0.json'), 'utf8')).pass0.seconds >= 0);
    assert.ok(atPass0, 'states.json written at the end of pass 0');
    // (Kept as it stood, with pass 0's time: scored after the run.)
    const kept0 = JSON.parse(readFileSync(join(out, 'states-pass0b.json'), 'utf8'));
    assert.equal(kept0.states.length, atPass0.states.length);
    assert.ok(kept0.pass0.seconds >= 0 && kept0.pass0.sinceStart >= kept0.pass0.seconds, JSON.stringify(kept0.pass0));
    for (const r of ROUTES) assert.ok(atPass0.states.some((s) => s.route === `/${r}`), `/${r} has a state after pass 0: ${atPass0.states.map((s) => s.route).join(' ')}`);
    // (The start page's variants wait for the depth phase: none rendered before pass 0, some after.)
    const startRuns = (r) => (r.variantRuns ?? []).filter((v) => v.route.startsWith('/|'));
    assert.deepEqual(startRuns(kept0), [], JSON.stringify(kept0.variantRuns));
    assert.ok(startRuns(JSON.parse(readFileSync(join(out, 'states.json'), 'utf8'))).length, 'the start page is varied after pass 0');
    const deferredAt = lines.findIndex((l) => l === '    /: repair and variants after pass 0');
    assert.ok(deferredAt >= 0 && deferredAt < lines.findIndex((l) => /^pass 0:/.test(l)), log.slice(0, 1500));
    // (No route explored in depth before pass 0 but the start page.)
    const depth = lines.filter((l) => /^route \/r\d/.test(l));
    const p0 = lines.findIndex((l) => /^pass 0:/.test(l));
    assert.ok(depth.length && lines.indexOf(depth[0]) > p0, log.slice(0, 1500));
  } finally {
    server.close();
    rmSync(out, { recursive: true, force: true });
  }
});

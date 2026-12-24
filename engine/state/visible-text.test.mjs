// A state's text is what the page shows, on a local app (no network):
//   node --test engine/state/visible-text.test.mjs
// Overnight Vikunja (2026-11-05) asked whether a kept state's text could be a
// view the page no longer shows: a KeepAlive copy of the previous view, or a
// leaving transition, left in the DOM transparent or off the page, while the
// new view is empty. innerText reads both. Here /old shows its list; /new
// keeps that list in the DOM (opacity 0, and a copy moved off the page) and
// shows nothing of its own: its state must be blank, a route not reached.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtempSync, rmSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

process.env.WRKR_ROUTE_BUDGET_MS = '60000';
const { explore } = await import('./explore.js');
const { brokenReason } = await import('../static/coverage-from-run.mjs');

const LIST = "'<h1>Tasks</h1><ul>' + ['Write the report', 'Call the plumber', 'Book the train to Leeds'].map((t) => '<li>' + t + '</li>').join('') + '</ul>'";
const APP = `const page = location.pathname;
const main = document.createElement('main');
document.body.append(main);
if (page === '/old') main.innerHTML = ${LIST} + '<a href="/new">new</a>';
else if (page === '/new') {
  // (The old view kept alive, unseen: transparent, and a copy off the page.)
  const kept = document.createElement('section');
  kept.style.opacity = '0';
  kept.innerHTML = ${LIST};
  const away = document.createElement('section');
  away.style.cssText = 'position:absolute;left:-10000px;top:0';
  away.innerHTML = ${LIST};
  main.append(kept, away, document.createElement('div'));
} else main.innerHTML = '<h1>Home</h1><p>Two pages of tasks, an old one and a new one.</p><a href="/old">old</a>';`;

test('text kept in the DOM but not shown is not the page\'s: the empty new view is blank', { timeout: 900_000 }, async () => {
  const server = createServer((req, res) => {
    const path = new URL(req.url, 'http://x').pathname;
    if (path === '/app.js') return res.writeHead(200, { 'content-type': 'text/javascript' }).end(APP);
    res.writeHead(200, { 'content-type': 'text/html' }).end('<!doctype html><html lang="en"><head><title>t</title></head><body><script src="/app.js"></script></body></html>');
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const out = mkdtempSync(join(tmpdir(), 'wrkr-visible-'));
  try {
    await explore(`http://127.0.0.1:${server.address().port}/`, { maxRoutes: 3, outDir: out, log: () => {} });
    const { states } = JSON.parse(readFileSync(join(out, 'states.json'), 'utf8'));
    const of = (r) => states.filter((s) => s.route === r && !s.auth);
    assert.ok(of('/old').length && of('/new').length, states.map((s) => s.route).join(' '));
    for (const s of of('/old')) { assert.match(s.screen, /Book the train to Leeds/); assert.equal(brokenReason(s), null); }
    for (const s of of('/new')) {
      assert.doesNotMatch(s.screen, /Book the train/, s.screen);
      assert.equal(brokenReason(s), 'blank', s.screen);
    }
  } finally {
    server.close();
    rmSync(out, { recursive: true, force: true });
  }
});

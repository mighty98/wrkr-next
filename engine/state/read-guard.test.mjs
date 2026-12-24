// A route whose guard lets only some users in is explored with one it lets in, on a local app (no network):
//   node --test engine/state/read-guard.test.mjs
// /admin sends anyone whose role isn't 'admin' home (Mealie's admin-only
// middleware: if (!user.value?.admin) return navigateTo('/')). Signed in,
// the engine's user isn't one: the route lands on /. Reading the guard, the
// field that render read with a value that lets no one in (role) is set to
// one that does, for /admin alone, and its own page is kept.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtempSync, rmSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

process.env.WRKR_ROUTE_BUDGET_MS = '60000';
const { explore } = await import('./explore.js');

const APP = `const main = document.createElement('main');
document.body.append(main);
const token = localStorage.getItem('token');
if (!token) { main.innerHTML = '<h1>Welcome</h1><a href="/admin">Admin</a>'; }
else fetch('/api/me', { headers: { authorization: 'Bearer ' + token } }).then((r) => r.json()).then((me) => {
  if (location.pathname === '/admin') {
    if (me.role !== 'admin') { history.replaceState(null, '', '/'); main.innerHTML = '<h1>Home</h1><p>Hello ' + me.name + '</p><a href="/admin">Admin</a>'; return; }
    main.innerHTML = '<h1>Admin</h1><table><tr><th>User</th></tr><tr><td>' + me.name + '</td></tr></table>';
  } else main.innerHTML = '<h1>Home</h1><p>Hello ' + me.name + '</p><a href="/admin">Admin</a>';
});`;

test('a guard comparing the user\'s role: /admin is explored with role = admin, for itself alone', { timeout: 900_000 }, async () => {
  const server = createServer((req, res) => {
    const path = new URL(req.url, 'http://x').pathname;
    if (path === '/app.js') return res.writeHead(200, { 'content-type': 'text/javascript' }).end(APP);
    if (path.startsWith('/api/')) return res.writeHead(404).end();
    res.writeHead(200, { 'content-type': 'text/html' }).end('<!doctype html><html lang="en"><head><title>t</title></head><body><script src="/app.js"></script></body></html>');
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const out = mkdtempSync(join(tmpdir(), 'wrkr-read-guard-'));
  const lines = [];
  try {
    await explore(`http://127.0.0.1:${server.address().port}/`, { maxRoutes: 2, outDir: out, log: (l) => lines.push(String(l)) });
    const log = lines.join('\n');
    const guard = lines.find((l) => /\/admin \(signed in\): its guard lets \S*role = "admin" in/.test(l));
    assert.ok(guard, lines.filter((l) => /admin|guard/.test(l)).join('\n') || log.slice(-2000));
    const { states } = JSON.parse(readFileSync(join(out, 'states.json'), 'utf8'));
    assert.ok(states.some((s) => s.route === '/admin' && s.auth && s.at === '/admin' && /Admin/.test(s.screen)), states.map((s) => `${s.route} ${s.auth} ${s.at}`).join(' | '));
    // (Other routes keep their user: the home page signed in is no admin's.)
    assert.ok(states.some((s) => s.route === '/' && s.auth && /Hello/.test(s.screen)));
  } finally {
    server.close();
    rmSync(out, { recursive: true, force: true });
  }
});

// A route behind a guard that compares two of the user's fields is let in
// within pass 0's two tries (explore.js readGuard: the fields its own
// redirect read, opened, and those it reads next):
//   node --test engine/state/guard-own.test.mjs
// /admin lets in only admin; /household only a user with canManage and
// advanced both (Mealie's /household/webhooks: advanced-only and
// can-manage-household-only). Signed in, the engine's user is neither: each
// is sent to /. Tried one field at a time, the flips that let another route
// in first, two tries spent nothing on /household's own pair: Mealie's
// /household, /group/migrations and 15 more stayed out (scoreboard
// 2026-11-18). Its own reads, followed (canManage opened, then advanced
// read and opened), let it in at the second try.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtempSync, rmSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

process.env.WRKR_BREADTH = '1';
process.env.WRKR_ROUTE_BUDGET_MS = '60000';
const { explore } = await import('./explore.js');

const APP = `const main = document.createElement('main');
document.body.append(main);
const token = localStorage.getItem('token');
const home = (me) => { history.replaceState(null, '', '/'); main.innerHTML = '<h1>Home</h1><p>Hello ' + me.name + '</p><a href="/admin">Admin</a> <a href="/household">Household</a>'; };
if (!token) main.innerHTML = '<h1>Welcome</h1><a href="/admin">Admin</a> <a href="/household">Household</a>';
else fetch('/api/me', { headers: { authorization: 'Bearer ' + token } }).then((r) => r.json()).then((me) => {
  const p = location.pathname;
  if (p === '/admin') { if (!me.admin) return home(me); main.innerHTML = '<h1>Admin</h1><table><tr><th>User</th></tr><tr><td>' + me.name + '</td></tr></table>'; }
  else if (p === '/household') { if (!me.canManage || !me.advanced) return home(me); main.innerHTML = '<h1>Household</h1><form><label>Name <input value="' + me.name + '"></label></form>'; }
  else home(me);
});`;

test('a route whose guard compares two fields is let in within pass 0', { timeout: 900_000 }, async () => {
  const server = createServer((req, res) => {
    const path = new URL(req.url, 'http://x').pathname;
    if (path === '/app.js') return res.writeHead(200, { 'content-type': 'text/javascript' }).end(APP);
    if (path.startsWith('/api/')) return res.writeHead(404).end();
    res.writeHead(200, { 'content-type': 'text/html' }).end('<!doctype html><html lang="en"><head><title>t</title></head><body><script src="/app.js"></script></body></html>');
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const out = mkdtempSync(join(tmpdir(), 'wrkr-guard-own-'));
  const lines = [];
  try {
    await explore(`http://127.0.0.1:${server.address().port}/`, { maxRoutes: 3, outDir: out, log: (l) => lines.push(String(l)) });
    const log = lines.join('\n');
    const pass0 = JSON.parse(readFileSync(join(out, 'states-pass0.json'), 'utf8'));
    const at = (r) => pass0.states.filter((s) => s.route === r && s.auth).map((s) => s.at);
    assert.ok(at('/household').includes('/household'), `/household signed in after pass 0: ${at('/household')}\n${lines.filter((l) => /guard/.test(l)).join('\n')}`);
    assert.ok(at('/admin').includes('/admin'), `/admin signed in after pass 0: ${at('/admin')}`);
    assert.match(log, /\/household \(signed in\): its guard lets (?=.*canManage = true)(?=.*advanced = true).* in \(2 tries\)/, lines.filter((l) => /guard/.test(l)).join('\n'));
  } finally {
    server.close();
    rmSync(out, { recursive: true, force: true });
  }
});

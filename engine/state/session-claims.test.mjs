// Vikunja's guard: a JWT the app decodes itself, and a route let in only
// while `authenticated && session.type === AUTH.USER`, the type read on a
// copy of the payload (the probe doesn't see it) and compared with another
// member of the enum on the payload itself. 20 stored settings beside it and
// the start page's cap of 15: the claims the app compares are set from its
// comparisons before the search spends the cap, and the signed-in page is
// reached by pass 0 (slot 85: Vikunja's 17 signed-in states at /login, its
// token's type left a marker):
//   node --test engine/state/session-claims.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtempSync, rmSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

process.env.WRKR_BREADTH = '1';
process.env.WRKR_START_LEARN_RENDERS = '15';
process.env.WRKR_ROUTE_BUDGET_MS = '60000';
const { explore } = await import('./explore.js');

const KEYS = Array.from({ length: 20 }, (_, i) => `app.setting${i}`);
const APP = `
const AUTH = { UNKNOWN: 0, USER: 1, LINK_SHARE: 2 };
const main = document.createElement('main'); document.body.append(main);
const settings = ${JSON.stringify(KEYS)}.map((k) => localStorage.getItem(k));
let authenticated = false, session = null;
const jwt = localStorage.getItem('token');
if (jwt) {
  try {
    const info = JSON.parse(atob(jwt.split('.')[1].replace(/-/g, '+').replace(/_/g, '/')));
    authenticated = info.exp >= Math.round(Date.now() / 1000);
    session = { ...info };
    if (info.type !== AUTH.LINK_SHARE) document.title = 'App';
  } catch {}
}
const authUser = authenticated && session?.type === AUTH.USER;
const links = ['a', 'b', 'c'].map((p) => '<a href="/' + p + '">' + p + '</a>').join(' ');
if (authUser) {
  main.innerHTML = '<h1>Dashboard</h1><nav>' + links + '</nav><ul></ul>';
  settings.forEach((s, i) => { const li = document.createElement('li'); li.textContent = 'setting ' + i + ': ' + (s ?? 'default'); main.querySelector('ul').append(li); });
} else {
  history.replaceState(null, '', '/login');
  main.innerHTML = '<h1>Sign in</h1><form><label>Name <input></label><button>Go</button></form>' + links;
}`;

test('the claims a route guard compares are set from its comparisons within the start page\'s cap', { timeout: 600_000 }, async () => {
  const server = createServer((req, res) => {
    if (req.url === '/app.js') return res.writeHead(200, { 'content-type': 'text/javascript' }).end(APP);
    res.writeHead(200, { 'content-type': 'text/html' }).end('<!doctype html><html lang="en"><head><title>t</title></head><body><script src="/app.js"></script></body></html>');
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const out = mkdtempSync(join(tmpdir(), 'wrkr-claims-'));
  const lines = [];
  try {
    await explore(`http://127.0.0.1:${server.address().port}/`, { maxRoutes: 4, outDir: out, log: (l) => lines.push(String(l)) });
    const said = lines.filter((l) => /session|claims|renders spent/.test(l)).join('\n');
    const p0 = JSON.parse(readFileSync(join(out, 'states-pass0.json'), 'utf8'));
    assert.ok(p0.states.some((s) => s.auth && /Dashboard/.test(s.text ?? '')), `a signed-in dashboard by pass 0:\n${said}\n${p0.states.map((s) => `${s.auth ? 'in ' : 'out'} ${s.route} at ${s.at} ${(s.text ?? '').slice(0, 30)}`).join('\n')}`);
    console.log(`session-claims: ${said.replace(/\n/g, ' | ').slice(0, 300)}`);
  } finally {
    server.close();
    rmSync(out, { recursive: true, force: true });
  }
});

// A Vikunja-like sign-in: a JWT in localStorage the app decodes itself and
// lets in only while its exp is ahead and its type is a user's, 20 stored
// settings beside it, and a flag in sessionStorage whose mere presence signs
// the page out (a "logged out" marker). Every key planted, the page is
// signed out: the flag is found and left out, the token's claims are what
// the app's code compares them with, and the signed-in page is reached with
// the start page's cap (15 renders) spent before the session is decided:
//   node --test engine/state/session-flags.test.mjs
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
function user() {
  if (sessionStorage.getItem('loggedOut') !== null) return null;
  const jwt = localStorage.getItem('token');
  if (!jwt) return null;
  try {
    const info = JSON.parse(atob(jwt.split('.')[1].replace(/-/g, '+').replace(/_/g, '/')));
    return info.exp >= Math.round(Date.now() / 1000) && info.type === AUTH.USER ? info : null;
  } catch { return null; }
}
const u = user();
const links = ['a', 'b', 'c'].map((p) => '<a href="/' + p + '">' + p + '</a>').join(' ');
if (u) {
  main.innerHTML = '<h1>Dashboard</h1><p>Hello ' + u.username + '</p><nav>' + links + '</nav><ul></ul>';
  settings.forEach((s, i) => { const li = document.createElement('li'); li.textContent = 'setting ' + i + ': ' + (s ?? 'default'); main.querySelector('ul').append(li); });
} else main.innerHTML = '<h1>Sign in</h1><form><label>Name <input></label><button>Go</button></form>' + links;`;

test('a JWT the app checks itself and a "logged out" flag: the signed-in page is reached', { timeout: 600_000 }, async () => {
  const server = createServer((req, res) => {
    if (req.url === '/app.js') return res.writeHead(200, { 'content-type': 'text/javascript' }).end(APP);
    res.writeHead(200, { 'content-type': 'text/html' }).end('<!doctype html><html lang="en"><head><title>t</title></head><body><script src="/app.js"></script></body></html>');
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const out = mkdtempSync(join(tmpdir(), 'wrkr-flags-'));
  const lines = [];
  try {
    await explore(`http://127.0.0.1:${server.address().port}/`, { maxRoutes: 4, outDir: out, log: (l) => lines.push(String(l)) });
    const said = lines.filter((l) => /session|signed in without|logged out/.test(l)).join('\n');
    const run = JSON.parse(readFileSync(join(out, 'states.json'), 'utf8'));
    assert.ok(run.states.some((s) => s.auth && /Dashboard/.test(s.text ?? '')), `a signed-in state shows the dashboard:\n${said}\n${run.states.map((s) => `${s.auth ? 'in ' : 'out'} ${s.route} ${(s.text ?? '').slice(0, 40)}`).join('\n')}`);
    assert.ok(!(run.session ?? []).includes('sessionStorage:loggedOut'), `the flag isn't in the session: ${run.session}\n${said}`);
    assert.ok((run.session ?? []).includes('localStorage:token'), `the token is: ${run.session}\n${said}`);
    console.log(`session-flags: ${said.replace(/\n/g, ' | ').slice(0, 400)}`);
  } finally {
    server.close();
    rmSync(out, { recursive: true, force: true });
  }
});

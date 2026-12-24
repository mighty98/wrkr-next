// The session a run decides doesn't depend on what the search built before
// it, on local apps (no network):
//   node --test engine/state/session-explore.test.mjs
// One app signs in with a stored token whose type is "user", and reads the
// token's sid for presence (sid ?? null), as Vikunja does. Run B's page
// also loads and branches on other data first, so the world around the
// session search differs; run C's also runs more code for some user names,
// so another session field's candidates gain different amounts. All three
// must sign in with the same session, none of it picked by how much code a
// value ran.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtempSync, rmSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { explore } from './explore.js';

// (One function per page, as a component per route would be.)
const app = (extra) => `function signIn(main) {
  main.insertAdjacentHTML('beforeend', '<h1>Sign in</h1><form><label>Email <input type="email" name="email"></label><label>Password <input type="password" name="password"></label><button>Sign in</button></form>');
}
function dashboard(main, t) {
  const sid = t.sid ?? null;
  ${extra === 'username' ? "if (Number(t.username) > 2) welcome(main, t.username);" : ''}
  const rows = ['Inbox', 'Today', 'Upcoming'].map((n) => '<li>' + n + '</li>').join('');
  main.insertAdjacentHTML('beforeend', '<h1>Dashboard</h1><nav><a href="/">Home</a></nav><ul>' + rows + '</ul><p>Session ' + (sid ? 'open' : 'none') + '</p>');
}
function welcome(main, name) {
  main.insertAdjacentHTML('beforeend', '<section><h2>Welcome back</h2><p>' + name + '</p></section>');
}
function stats(main, s) {
  if (s.count > 2 && s.label.startsWith('a')) main.insertAdjacentHTML('beforeend', '<p>Busy</p>');
}
(async () => {
  const main = document.createElement('main');
  document.body.append(main);
  ${extra === 'stats' ? "stats(main, await fetch('/api/stats').then((r) => r.json()));" : ''}
  const raw = localStorage.getItem('token');
  const t = raw ? JSON.parse(raw) : null;
  if (!t || t.type !== 'user') signIn(main);
  else dashboard(main, t);
})();`;

async function run(extra) {
  const server = createServer((req, res) => {
    const path = new URL(req.url, 'http://x').pathname;
    if (path === '/app.js') return res.writeHead(200, { 'content-type': 'text/javascript' }).end(app(extra));
    if (path.startsWith('/api/')) return res.writeHead(404).end();
    res.writeHead(200, { 'content-type': 'text/html' }).end('<!doctype html><html lang="en"><head><title>t</title></head><body><script src="/app.js"></script></body></html>');
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const out = mkdtempSync(join(tmpdir(), 'wrkr-session-'));
  try {
    await explore(`http://127.0.0.1:${server.address().port}/`, { maxRoutes: 1, outDir: out, log: () => {} });
    return JSON.parse(readFileSync(join(out, 'states.json'), 'utf8'));
  } finally {
    server.close();
    rmSync(out, { recursive: true, force: true });
  }
}

test('three runs whose worlds differ before the session search keep the same session, and sign in', async () => {
  const runs = [await run(''), await run('stats'), await run('username')];
  const [a, b, c] = runs;
  const token = (r) => r.endpoints['storage:localStorage:token'];
  for (const r of runs) {
    assert.deepEqual(r.session, ['localStorage:token'], `signed in with the token: ${JSON.stringify(r.session)}`);
    assert.ok(r.states.some((s) => s.auth && /Dashboard/.test(s.screen)), 'a signed-in state shows the dashboard');
    assert.match(r.types['storage:localStorage:token|sid']?.evidence ?? '', /^read for presence/, JSON.stringify(r.types['storage:localStorage:token|sid']));
  }
  const session = (r) => ({ type: token(r).type, sid: token(r).sid });
  assert.deepEqual(session(b), session(a), 'the same session with other data first');
  assert.deepEqual(session(c), session(a), 'the same session where a user name runs more code');
  // (No session field was picked by how much code it ran.)
  for (const r of runs) for (const [k, t] of Object.entries(r.types)) if (k.startsWith('storage:')) assert.doesNotMatch(t.evidence ?? '', /runs (more|the most) app code/, k);
});

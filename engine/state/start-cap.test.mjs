// Breadth first, every render of the start page's pass counts toward its
// cap (WRKR_START_LEARN_RENDERS): its search's, its session's (a render per
// stored key), and its search again with the session. A start page that
// reads 25 stored settings and a token is decided within the cap, or left
// to a later route, and pass 0 comes: react-admin's signed-in session, a
// render per stored key, went on 600 s past its search's 15 renders. The
// keys the cap left untried stay in the session, provisional, and are tried
// on later routes' passes, each within the same cap, until it is decided.
//   node --test engine/state/start-cap.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtempSync, rmSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

process.env.WRKR_BREADTH = '1';
process.env.WRKR_START_LEARN_RENDERS = '8';
process.env.WRKR_ROUTE_BUDGET_MS = '60000';
const { explore } = await import('./explore.js');

const KEYS = Array.from({ length: 25 }, (_, i) => `app.setting${i}`);
// (Signed in, the page runs code of its own, a dashboard's widgets: more
// than two signed-out renders differ by, so the session is the engine's to
// decide.)
const WIDGETS = Array.from({ length: 12 }, (_, i) => `function w${i}(s) { const n = s.filter(Boolean).length + ${i}; const li = document.createElement('li'); li.textContent = 'widget ${i}: ' + n; return li; }`).join(';');
const APP = `${WIDGETS}
const main = document.createElement('main'); document.body.append(main);
const settings = ${JSON.stringify(KEYS)}.map((k) => localStorage.getItem(k));
const token = localStorage.getItem('token');
const LINKS = ['a', 'b', 'c', 'd', 'e', 'f'].map((p) => '<a href="/' + p + '">' + p + '</a>').join(' ');
function dashboard() { main.innerHTML = '<h1>Dashboard ' + location.pathname + '</h1><nav>' + LINKS + '</nav><ul></ul>'; const ul = main.querySelector('ul'); [${Array.from({ length: 12 }, (_, i) => `w${i}`).join(', ')}].forEach((w) => ul.append(w(settings))); }
function signIn() { main.innerHTML = '<h1>Sign in</h1><form><label>Name <input></label><button>Go</button></form><a href="/a">a</a>'; }
(token ? dashboard : signIn)();`;

test('the start page\'s session is decided within its cap, pass 0 comes, and later routes decide the rest', { timeout: 600_000 }, async () => {
  const server = createServer((req, res) => {
    if (req.url === '/app.js') return res.writeHead(200, { 'content-type': 'text/javascript' }).end(APP);
    res.writeHead(200, { 'content-type': 'text/html' }).end('<!doctype html><html lang="en"><head><title>t</title></head><body><script src="/app.js"></script></body></html>');
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const out = mkdtempSync(join(tmpdir(), 'wrkr-startcap-'));
  const lines = [];
  try {
    await explore(`http://127.0.0.1:${server.address().port}/`, { maxRoutes: 7, outDir: out, log: (l) => lines.push(String(l)) });
    const log = lines.join('\n');
    assert.match(log, /^pass 0/m, `pass 0 came:\n${lines.filter((l) => /session|spent|pass 0/.test(l)).join('\n')}`);
    // (The start page's renders: every render before pass 0, the run's
    // count when pass 0 is written less pass 0's own. Signed out and signed
    // in, at most the cap each, and a few cached or crashed retries.)
    // (Worlds rendered: the live renderer's cold loads checking a swap,
    // stats.checks, are its own work, not the cap's.)
    const r0 = JSON.parse(readFileSync(join(out, 'states-pass0.json'), 'utf8')).renders;
    const p0 = r0.renders - (r0.checks ?? 0);
    const [, n0, k0] = log.match(/^pass 0: .*?(\d+) renders(?: \((\d+) of them checks)?/m) ?? [];
    const ownP0 = Number(n0 ?? NaN) - Number(k0 ?? 0);
    const start = p0 - ownP0;
    assert.ok(start <= 2 * 8 + 4, `the start page's pass took ${start} renders, the cap is 8 a sign-in state: ${lines.filter((l) => /session/.test(l)).join(' | ')}`);
    // (The keys left untried are marked provisional, and decided on later routes: only the token stays.)
    const said = lines.filter((l) => /session/.test(l)).join('\n');
    assert.match(log, /session: .*provisional: /, `the untried keys are provisional:\n${said}`);
    const run = JSON.parse(readFileSync(join(out, 'states.json'), 'utf8'));
    assert.deepEqual({ session: run.session, provisional: run.provisional }, { session: ['localStorage:token'], provisional: undefined }, said);
    console.log(`start-cap: the start page's pass took ${start} renders; ${lines.filter((l) => /session:/.test(l)).join(' | ')}`);
  } finally {
    server.close();
    rmSync(out, { recursive: true, force: true });
  }
});

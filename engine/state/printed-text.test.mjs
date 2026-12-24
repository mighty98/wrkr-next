// A value the page turns into text is text: Vikunja's header prints the
// user's name, as Vue's text interpolation does (an object through
// JSON.stringify: "{}"), on every signed-in page. The start page's search
// reads the name (it isn't printed there) and spends its cap on 40 other
// fields, so the name is an unknown when pass 0's renders print it: it is typed text from the first render that
// prints it, and the pages after it show a name, not "{}" (slot 85: 42 of
// Vikunja's signed-in pages showed "Keep going, {}"):
//   node --test engine/state/printed-text.test.mjs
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

const FIELDS = Array.from({ length: 40 }, (_, i) => `f${i}`);
const APP = `
const main = document.createElement('main'); document.body.append(main);
const show = (v) => (v !== null && typeof v === 'object' ? JSON.stringify(v) : String(v ?? ''));
const pages = ['a', 'b', 'c', 'd'];
const nav = pages.map((p) => '<a href="/' + p + '">' + p + '</a>').join(' ');
if (!localStorage.getItem('token')) main.innerHTML = '<h1>Sign in</h1><form><label>Name <input></label><button>Go</button></form>' + nav;
else if (location.pathname === '/') fetch('/api/home').then((r) => r.json()).then((h) => { main.innerHTML = '<h1>Home</h1><p>' + ${JSON.stringify(FIELDS)}.map((k) => k + ': ' + show(h[k])).join(', ') + '</p><nav>' + nav + '</nav>'; return fetch('/api/user').then((r) => r.json()).then((u) => { if (u.name) document.title = 'Home'; }); });
else fetch('/api/user').then((r) => r.json()).then((u) => { const h = document.createElement('header'); h.textContent = 'Keep going, ' + show(u.name); main.append(h); main.insertAdjacentHTML('beforeend', '<h1>Page ' + location.pathname + '</h1><nav>' + nav + '</nav>'); });`;

test('a value the page prints as text is typed text from the first render that prints it', { timeout: 600_000 }, async () => {
  const server = createServer((req, res) => {
    if (req.url === '/app.js') return res.writeHead(200, { 'content-type': 'text/javascript' }).end(APP);
    if (req.url.startsWith('/api/')) return res.writeHead(200, { 'content-type': 'application/json' }).end('{}');
    res.writeHead(200, { 'content-type': 'text/html' }).end('<!doctype html><html lang="en"><head><title>t</title></head><body><script src="/app.js"></script></body></html>');
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const out = mkdtempSync(join(tmpdir(), 'wrkr-printed-'));
  const lines = [];
  try {
    await explore(`http://127.0.0.1:${server.address().port}/`, { maxRoutes: 5, outDir: out, log: (l) => lines.push(String(l)) });
    const p0 = JSON.parse(readFileSync(join(out, 'states-pass0.json'), 'utf8'));
    const pages = p0.states.filter((s) => s.auth && /Page \//.test(s.text ?? ''));
    const shown = pages.map((s) => `${s.route}: ${(s.text ?? '').slice(0, 40)}`).join('\n');
    assert.ok(pages.length >= 2, `signed-in pages by pass 0:\n${shown}`);
    // (The first page to print it may show "{}"; those after it don't.)
    assert.ok(pages.filter((s) => /\{\}|\[object Object\]/.test(s.text ?? '')).length <= 1, `the name is text after its first print:\n${shown}\n${lines.filter((l) => /printed it as text/.test(l)).join('\n')}`);
    console.log(`printed-text: ${lines.filter((l) => /printed it as text/.test(l)).join(' | ')}`);
  } finally {
    server.close();
    rmSync(out, { recursive: true, force: true });
  }
});

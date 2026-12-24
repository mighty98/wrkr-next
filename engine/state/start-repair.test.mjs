// A signed-in start page that throws where it reads a field, "reading
// 'length'" (Mealie's /: repaired or not by which of the search's renders, 3
// at once, fit in its 15). The field read where it threw is repaired first,
// before the search spends the cap: whatever order the page reads its other
// fields in (shuffled, a seed a run), the start page's pass is past the
// throw before pass 0, every run:
//   node --test engine/state/start-repair.test.mjs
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
const shuffled = (seed) => { const a = [...FIELDS]; let x = seed; for (let i = a.length - 1; i > 0; i--) { x = (x * 1103515245 + 12345) % 2147483648; const j = x % (i + 1); [a[i], a[j]] = [a[j], a[i]]; } return a; };
const app = (seed) => `
const main = document.createElement('main'); document.body.append(main);
if (!localStorage.getItem('token')) main.innerHTML = '<h1>Sign in</h1><form><label>Name <input></label><button>Go</button></form><a href="/a">a</a>';
else fetch('/api/home').then((r) => r.json()).then((home) => {
  const shown = ${JSON.stringify(shuffled(seed))}.map((k) => k + ': ' + home[k]).join(', ');
  const r = home.recipes; if (!Array.isArray(r)) throw new TypeError("Cannot read properties of undefined (reading 'length')"); const n = r.length;
  main.innerHTML = '<h1>Home</h1><p>Recipes: ' + n + '</p><p>' + shown + '</p><nav><a href="/a">a</a> <a href="/b">b</a></nav>';
});`;

for (const seed of [1, 2, 3]) {
  test(`a signed-in start page that throws on a field is repaired within its cap (seed ${seed})`, { timeout: 600_000 }, async () => {
    const server = createServer((req, res) => {
      if (req.url === '/app.js') return res.writeHead(200, { 'content-type': 'text/javascript' }).end(app(seed));
      if (req.url.startsWith('/api/')) return res.writeHead(200, { 'content-type': 'application/json' }).end('{}');
      res.writeHead(200, { 'content-type': 'text/html' }).end('<!doctype html><html lang="en"><head><title>t</title></head><body><script src="/app.js"></script></body></html>');
    });
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    const out = mkdtempSync(join(tmpdir(), 'wrkr-startrepair-'));
    const lines = [];
    try {
      await explore(`http://127.0.0.1:${server.address().port}/`, { maxRoutes: 3, outDir: out, log: (l) => lines.push(String(l)) });
      const p0 = JSON.parse(readFileSync(join(out, 'states-pass0.json'), 'utf8'));
      const said = lines.filter((l) => /repaired|base not kept|session|renders spent/.test(l)).join('\n');
      assert.ok(p0.states.some((s) => s.auth && s.route === '/' && /Recipes: 0/.test(s.text ?? '')), `the start page's signed-in base is past the throw by pass 0:\n${said}`);
      console.log(`start-repair seed ${seed}: ${lines.filter((l) => /repaired/.test(l)).join(' | ').slice(0, 200)}`);
    } finally {
      server.close();
      rmSync(out, { recursive: true, force: true });
    }
  });
}

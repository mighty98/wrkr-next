// A guard comparing a route parameter with a field, read from the code, on a local app (no network):
//   node --test engine/state/guard-equal.test.mjs
// Mealie's group-only middleware: `if (t.params.groupSlug !== r.value?.groupSlug)
// return navigateTo('/')`. The engine filled /g/:groupSlug()/r/create… from a
// link's value while the user's groupSlug was another: all ten sent home, a
// guard no flip of a flag passes. Read from the code, the route is filled
// with the field's value: the route and the user agree from the first render.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtempSync, rmSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

process.env.WRKR_ROUTE_BUDGET_MS = '60000';
const { explore, guardEqualitiesIn } = await import('./explore.js');

test('guards comparing a route parameter with a field, read from code', () => {
  assert.deepEqual(guardEqualitiesIn(['var r=t(t=>{let{user:r}=n();if(t.params.groupSlug!==r.value?.groupSlug)return e(`/`)});']), [{ param: 'groupSlug', field: 'groupSlug' }]);
  assert.deepEqual(guardEqualitiesIn(['if (user.value.slug != route.params.slug) go()']), [{ param: 'slug', field: 'slug' }]);
  // (A parameter used, not compared with a field: none.)
  assert.deepEqual(guardEqualitiesIn(['fetch(`/api/${route.params.id}`)', 'const a = params.id + 1']), []);
});

const APP = `const main = document.createElement('main');
document.body.append(main);
const page = location.pathname;
fetch('/api/me').then((r) => r.json()).then((me) => {
  const m = page.match(/^\\/g\\/([^/]+)\\/create$/);
  if (m) {
    const params = { slug: decodeURIComponent(m[1]) };
    if (params.slug !== me.slug) { history.replaceState(null, '', '/'); main.innerHTML = '<h1>Home</h1><p>Not your group</p>'; return; }
    main.innerHTML = '<h1>Create a recipe</h1><p>New recipe in your group</p>';
  } else {
    void me.slug;
    main.innerHTML = '<h1>Home</h1><p>Recipes from every group</p><a href="/g/other-group/create">Create in another group</a>';
  }
});`;

test('a route whose guard compares its parameter with the user\'s field is filled from that field: its page renders', { timeout: 900_000 }, async () => {
  const server = createServer((req, res) => {
    const path = new URL(req.url, 'http://x').pathname;
    if (path === '/app.js') return res.writeHead(200, { 'content-type': 'text/javascript' }).end(APP);
    if (path.startsWith('/api/')) return res.writeHead(404).end();
    res.writeHead(200, { 'content-type': 'text/html' }).end('<!doctype html><html lang="en"><head><title>t</title></head><body><script src="/app.js"></script></body></html>');
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const out = mkdtempSync(join(tmpdir(), 'wrkr-guard-equal-'));
  const lines = [];
  try {
    await explore(`http://127.0.0.1:${server.address().port}/`, { maxRoutes: 4, outDir: out, seedRoutes: ['/', '/g/:slug/create'], log: (l) => lines.push(String(l)) });
    const log = lines.join('\n');
    assert.match(log, /guards comparing a route parameter with a field: slug = slug/, log.slice(0, 1500));
    assert.match(log, /slug: filled with slug's value/, log.slice(0, 2500));
    const { states } = JSON.parse(readFileSync(join(out, 'states.json'), 'utf8'));
    assert.ok(states.some((s) => /^\/g\/[^/]+\/create$/.test(s.route) && s.route !== '/g/other-group/create' && /Create a recipe/.test(s.screen)), states.map((s) => `${s.route} ${s.at} ${(s.screen ?? '').slice(0, 30)}`).join(' | '));
  } finally {
    server.close();
    rmSync(out, { recursive: true, force: true });
  }
});

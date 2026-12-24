// A render that never settles is given up at the ceiling, its slot freed:
// a page whose main thread spins for good (no evaluate in it ever returns)
// comes back as a hung render in seconds, under both renderers:
//   node engine/state/render-ceiling.test.mjs
// (A render whose promise never settled held a whole Mealie run for 7 min.)
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

// (Each renderer in a process of its own: the renderer is chosen when the engine loads.)
if (!process.env.WRKR_CEILING_CHILD) {
  for (const renderer of ['session', 'cold']) {
    const r = spawnSync(process.execPath, [fileURLToPath(import.meta.url)], { env: { ...process.env, WRKR_CEILING_CHILD: '1', WRKR_RENDERER: renderer }, encoding: 'utf8', timeout: 120000 });
    process.stdout.write(r.stdout ?? '');
    assert.equal(r.status, 0, `${renderer}: ${(r.stderr ?? '').slice(-800)}`);
  }
  console.log('render ceiling: ok');
  process.exit(0);
}

process.env.WRKR_RENDER_CEILING_MS = '5000';
const src = `if (location.pathname === '/spin') setTimeout(() => { for (;;) {} }, 0); document.body.innerHTML = '<main><h1>ok</h1></main>';`;
const server = createServer((req, res) => req.url === '/app.js' ? res.writeHead(200, { 'content-type': 'text/javascript' }).end(src) : res.writeHead(200, { 'content-type': 'text/html' }).end('<!doctype html><html lang="en"><head><title>t</title></head><body><script src="/app.js"></script></body></html>')).listen(0, '127.0.0.1');
await new Promise((r) => server.once('listening', r));
const origin = `http://127.0.0.1:${server.address().port}/`;
{
  const renderer = process.env.WRKR_RENDERER;
  const { Renderer } = await import('./render.js');
  const logs = [];
  const r = await new Renderer(origin, { log: (l) => logs.push(l) }).start();
  const world = { bodies: {}, storage: null, override: null };
  const t = Date.now();
  const m = await r.render('/spin', world);
  const ms = Date.now() - t;
  assert.ok(m.crashed && /hung/.test(m.errors[0]), `${renderer}: given up as hung (${m.errors[0]})`);
  assert.ok(ms < 5000 + 20000, `${renderer}: given up at the ceiling, once, not rendered again (${ms} ms)`);
  assert.ok(logs.some((l) => /hung past 5 s/.test(l)), `${renderer}: logged with where it was`);
  const ok = await r.render('/', world);
  assert.ok(!ok.crashed && /ok/.test(ok.screen), `${renderer}: the next render runs (${ok.errors?.[0] ?? ok.screen})`);
  console.log(`${renderer}: hung render given up in ${ms} ms; ${logs.find((l) => /hung past/.test(l)).trim()}`);
  await Promise.race([r.close(), new Promise((res) => setTimeout(res, 10000))]);
}
server.close();
process.exit(0);

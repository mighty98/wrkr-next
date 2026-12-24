// --flows can't hang a scan: a page whose flows run past the per-page limit is
// recorded as timed out and the run goes on to the next page.
//   node cli/flows-limit.test.mjs
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runFlowsCli } from './flows.js';

// A page whose own script keeps the page busy for ever (a timer that re-arms
// itself and mutates the DOM), next to an ordinary one.
const PAGES = {
  '/busy.html': '<!doctype html><html lang="en"><title>Busy</title><main><button id="b">Go</button><p id="p"></p></main><script>let n=0;(function tick(){document.getElementById("p").textContent=n++;setTimeout(tick,5)})();document.getElementById("b").onclick=()=>{};</script></html>',
  '/plain.html': '<!doctype html><html lang="en"><title>Plain</title><main><h1>Plain</h1><p>Nothing to do here.</p></main></html>',
};
const server = createServer((req, res) => {
  const body = PAGES[new URL(req.url, 'http://x').pathname];
  res.writeHead(body ? 200 : 404, { 'content-type': 'text/html' }).end(body ?? '');
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const origin = `http://127.0.0.1:${server.address().port}`;
const outDir = mkdtempSync(join(tmpdir(), 'wrkr-flows-limit-'));
try {
  const t0 = Date.now();
  // A limit far below what any page takes: every page must time out, quickly, and the run must end.
  await runFlowsCli({ urls: [`${origin}/busy.html`, `${origin}/plain.html`], outDir, log: () => {}, pageLimitMs: 300 });
  const { results } = JSON.parse(readFileSync(join(outDir, 'flows.json'), 'utf8'));
  assert.equal(results.length, 2, 'both pages are in the results');
  assert.ok(results.every((r) => r.timedOut), 'both recorded as timed out');
  assert.ok(Date.now() - t0 < 30000, `the run ends soon after the limits (${Date.now() - t0} ms)`);
  assert.match(readFileSync(join(outDir, 'flows.md'), 'utf8'), /Timed out/);
  // With the normal limit the ordinary page completes.
  await runFlowsCli({ urls: [`${origin}/plain.html`], outDir, log: () => {} });
  const again = JSON.parse(readFileSync(join(outDir, 'flows.json'), 'utf8')).results;
  assert.equal(again[0].timedOut, undefined, 'an ordinary page finishes within the default limit');
  console.log('flows page limit: ok');
} finally {
  server.close();
  rmSync(outDir, { recursive: true, force: true });
}

// No wait without an end, and nothing kept that belongs to a page that was left.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { setFlagsFromString } from 'node:v8';
import { runInNewContext } from 'node:vm';
import { chromium } from 'playwright';
import { launchOptions } from '../../engine/browser.js';
import { side } from './drive.js';
import { both, enter, go } from './walk.js';

const skip = !!process.env.WRKR_SKIP_BROWSER;
async function served(answer, then) {
  const server = createServer(answer).listen(0, '127.0.0.1');
  await new Promise((ok) => server.once('listening', ok));
  const browser = await chromium.launch(launchOptions({ headless: true }));
  try { await then(browser, `http://127.0.0.1:${server.address().port}/`); } finally { await browser.close(); server.closeAllConnections(); server.close(); }
}

test('limits: a tab that crashes or hangs is given up in seconds, and the next window works', { skip, timeout: 180_000 }, () => served((q, r) => r.setHeader('content-type', 'text/html').end('<button id="a" onclick="this.textContent = \'done\'">Go</button><button id="hang" onclick="for (;;);">Hang</button>'), async (browser, url) => {
  const s = side(browser, { name: 'app', url, ours: true }), quick = async (what) => { const t = Date.now(); await what(); return Date.now() - t; };
  let v = await s.window();
  await enter(v, '/');
  v.cdp.send('Page.crash').catch(() => {});
  await assert.rejects(async () => { for (let n = 0; n < 50; n++) await go(v, { kind: 'click', path: '#a' }); });
  assert.ok(v.stuck);
  assert.ok(await quick(() => s.back(v)) < 20_000);
  v = await s.window(); await enter(v, '/');
  assert.ok(await quick(() => assert.rejects(go(v, { kind: 'click', path: '#hang' }), /stopped answering/)) < 20_000);
  assert.ok(v.stuck); await s.back(v);
  // a way in which only one of the two goes down says where
  const r = await both([s, s], '/', [{ kind: 'click', path: '#a' }, { kind: 'click', path: '#hang' }]);
  assert.deepEqual(r.failed, [1, 1]); assert.match(r.errors[0], /stopped answering/);
  v = await s.window(); await enter(v, '/'); assert.equal(await go(v, { kind: 'click', path: '#a' }), true); await s.back(v);
}));

test('limits: a page opened forty times leaves nothing behind', { skip, timeout: 180_000 }, () => {
  setFlagsFromString('--expose_gc'); const gc = runInNewContext('gc');
  // three megabytes of source map in every script, as a development server sends them
  const map = Buffer.from(JSON.stringify({ version: 3, sources: ['a.js'], sourcesContent: ['x'.repeat(2_200_000)], names: [], mappings: 'AAAA' })).toString('base64');
  return served((q, r) => (q.url === '/' ? r.setHeader('content-type', 'text/html').end('<p>Page</p><script src="/a.js"></script>') : r.setHeader('content-type', 'text/javascript').end(`window.n = ${Math.random()};\n//# sourceMappingURL=data:application/json;base64,${map}`)), async (browser, url) => {
    const s = side(browser, { name: 'app', url, ours: true }), v = await s.window(), held = () => { gc(); return process.memoryUsage().heapUsed / 1e6; };
    for (let n = 0; n < 5; n++) await enter(v, '/');
    const before = held();
    for (let n = 0; n < 40; n++) await enter(v, '/');
    const more = held() - before;
    assert.ok(more < 40, `${more.toFixed(0)} MB more`);
  });
});

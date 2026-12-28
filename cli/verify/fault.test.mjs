// A slip in our own code is told as ours, with its text, and leaves the result open: it is no word about the app.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium } from 'playwright';
import { launchOptions } from '../../engine/browser.js';
import { blame, inWords, or, slip } from './fault.js';
import { verifyLocal } from './index.js';

const thrown = async (f) => { try { await f(); } catch (e) { return e; } return null; };

test('what JavaScript throws here is ours, what somebody threw on purpose is not', async () => {
  const notThere = new Map(), mine = [await thrown(() => notThere()), await thrown(() => nowhere), await thrown(() => null.x)];   // eslint-disable-line no-undef
  for (const e of mine) { assert.equal(slip(e), true, String(e)); assert.match(blame(e), /\(fault\.test\.mjs:\d+\)\. That is a fault of this check, not of your change$/); assert.throws(() => or(null)(e), (x) => x === e); }
  // (An error on a page comes as Playwright's, whatever it is called there.)
  const page = Object.assign(new Error('page.evaluate: TypeError: x is not a function'), { name: 'TypeError' });
  for (const e of [page, new Error('page went down'), await thrown(() => fetch('http://127.0.0.1:1/')), await thrown(() => new URL('no address')), 'a word']) { assert.equal(slip(e), false, String(e)); assert.equal(or(7)(e), 7); assert.doesNotMatch(blame(e), /fault/); }
  assert.equal(inWords(new Error('page went down\nand more')), 'page went down');
});

/** A browser in which our side of a page has a slip: `spoil` is given each page. */
async function spoiled(spoil) {
  const browser = await chromium.launch(launchOptions({ headless: true })), open = browser.newContext.bind(browser);
  browser.newContext = async (...a) => { const c = await open(...a), page = c.newPage.bind(c); c.newPage = async () => { const p = await page(); spoil(p); return p; }; return c; };
  return browser;
}

test('an error in the walk itself is told as a fault of the check, with its text, and the result is open', { skip: !!process.env.WRKR_SKIP_BROWSER, timeout: 300_000 }, async (t) => {
  const slipped = async () => { const alike = new Map(); return alike(); };
  for (const [name, spoil] of [['in a step', (p) => { p.locator = slipped; for (const k of ['move', 'down', 'click']) p.mouse[k] = slipped; }], ['when a page is opened', (p) => { p.goto = slipped; }]]) await t.test(name, async () => {
    const dir = mkdtempSync(join(tmpdir(), 'wrkr-fault-')), git = (...a) => assert.equal(spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', ...a], { cwd: dir }).status, 0, a.join(' '));
    try {
      mkdirSync(join(dir, 'public'));
      writeFileSync(join(dir, 'server.js'), "const { readFileSync } = require('node:fs');\nrequire('node:http').createServer((q, s) => { const js = q.url === '/app.js'; s.writeHead(js || q.url === '/' ? 200 : 404, { 'content-type': js ? 'text/javascript' : 'text/html' }).end(js || q.url === '/' ? readFileSync(js ? 'public/app.js' : 'public/index.html') : ''); }).listen(process.env.PORT);\n");
      writeFileSync(join(dir, 'public/index.html'), '<!doctype html><title>Tea</title><button id="more">One more</button><p id="n">0 cups</p><script src="/app.js"></script>\n');
      const app = (add) => `let n = 0;\ndocument.getElementById('more').onclick = () => {\n  n += ${add};\n  document.getElementById('n').textContent = n + ' cups';\n};\n`;
      writeFileSync(join(dir, 'public/app.js'), app(1));
      git('init', '-qb', 'base0'); git('add', '-A'); git('commit', '-qm', 'one'); git('checkout', '-qb', 'work');
      writeFileSync(join(dir, 'public/app.js'), app(2)); git('commit', '-qam', 'two');
      const lines = [], r = await verifyLocal({ root: dir, base: 'base0', start: 'node server.js', calls: false, world: false, log: (l) => lines.push(l), launch: () => spoiled(spoil) });
      const said = [...(r.open ?? []).map((x) => `${x.what}: ${x.why}`), r.screens_not_checked ?? ''].join('\n'), all = `${said}\n${lines.join('\n')}`;
      assert.match(said, /alike is not a function \(fault\.test\.mjs:\d+\)[^\n]*That is a fault of (this check|the wrkr)/, all);
      assert.doesNotMatch(said, /it did not open|the page went down/, all);
      assert.deepEqual(r.findings, [], all);
    } finally { rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 300 }); }
  });
});

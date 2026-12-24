// What a page asks for and where it goes: all of it is known and waited for, whatever way it was asked, and nothing is
// waited for that will never come.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { chromium } from 'playwright';
import { launchOptions } from '../../engine/browser.js';
import { side } from './drive.js';
import { Outside } from './outside.js';
import { enter, go, look } from './walk.js';

const FILES = {
  '/': `<!doctype html><link rel="modulepreload" href="/b.js"><script src="/a.js"></script><script type="module" src="/m.js"></script><img src="/p.svg" alt=""><p id="t"></p>
<button id="lazy">Lazy</button><button id="again">Again</button><a id="two" href="/two">Two</a><button id="save">Save</button><button id="kept">Kept</button><button id="stop">Stop</button><button id="read">Read</button><button id="newer">Newer</button><button id="mail">Mail</button><button id="stay">Stay</button><form action="/two"><button id="form">Form</button></form>`,
  '/a.js': 'window.a = 1;', '/b.js': 'export const b = 2;', '/k.js': 'export const k = 4;', '/l.js': "import { k } from './k.js'; export const l = k - 1;", '/two': '<!doctype html><p>two</p><script src="/a.js"></script>',
  '/m.js': `import { b } from './b.js'; const $ = (i) => document.getElementById(i), save = (more) => fetch('/save', { method: 'POST', body: '{}', ...more }).catch(() => {});
$('t').textContent = 'm' + b;
$('lazy').onclick = async () => { const x = await import('./l.js'); $('t').textContent = 'lazy ' + x.l; };
$('again').onclick = () => { const s = document.createElement('script'); s.src = '/a.js'; s.onload = () => { $('t').textContent = 'read again'; }; document.head.append(s); };
$('save').onclick = () => { save(); location.href = '/two'; };
$('kept').onclick = () => { save({ keepalive: true }); location.href = '/two'; };
$('stop').onclick = () => { const c = new AbortController(); save({ signal: c.signal }); c.abort(); };
$('read').onclick = () => { const c = new AbortController(); save({ signal: c.signal, method: 'GET', body: undefined }); c.abort(); };
$('newer').onclick = () => { const c = new AbortController(); save({ signal: c.signal }); c.abort(); save(); };
$('mail').onclick = () => { location.href = 'mailto:a@example.com'; };
$('stay').onclick = () => { location.href = '/none'; };`,
};
const ENDS = { lazy: ['lazy 3'], again: ['read again'], two: ['two'], form: ['two'], save: ['two', 'POST /save the page was left'], kept: ['two'], stop: ['m2', 'POST /save it was called off'], read: ['m2'], newer: ['m2'], mail: ['m2'], stay: ['m2'] };

test('drive: whatever a step asks for has come when it is over, nothing is waited for in vain, and a change that was given up is told', { skip: !!process.env.WRKR_SKIP_BROWSER, timeout: 240_000 }, async () => {
  const s = createServer((q, r) => { const p = q.url.split('?')[0]; setTimeout(() => { if (p === '/none') r.writeHead(204).end(); else r.setHeader('content-type', p.endsWith('.js') ? 'text/javascript' : p.endsWith('.svg') ? 'image/svg+xml' : 'text/html').end(FILES[p] ?? '<svg xmlns="http://www.w3.org/2000/svg" width="9" height="9"/>'); }, 60); }).listen(0, '127.0.0.1');
  await new Promise((ok) => s.once('listening', ok));
  const browser = await chromium.launch(launchOptions({ headless: true, args: ['--disable-frame-rate-limit'] })), url = `http://127.0.0.1:${s.address().port}/`;
  try {
    const v = await side(browser, { name: 'one', url, ours: true, outside: new Outside() }).window(), seen = [];
    const step = async (name, f) => { const t = Date.now(); await f(); v.tell(); if (process.env.WRKR_DEBUG) console.log(`${name}: ${Date.now() - t} ms`); return [(await look([v]))[0].snap.lines[0], ...v.w.failed, ...v.w.gaveUp.map((x) => `${x.is.replace(url, '/')} ${x.how}`), ...(v.waits ? [`waits for ${v.waits}`] : []), ...[...v.open.values(), ...[...v.asked.values()].map((x) => x.is), ...v.unread.keys(), ...(v.leaving ? ['the next page'] : [])].map((x) => `still open: ${x}`)]; };
    for (const p of Object.keys(ENDS)) for (let n = 0; n < 2; n++) { assert.deepEqual(await step('open', () => enter(v, '/')), ['m2'], `opened for ${p}`); seen.push([p, await step(p, () => go(v, { kind: 'click', path: `#${p}` }))]); }
    assert.deepEqual(seen, Object.entries(ENDS).flatMap((x) => [x, x]));
  } finally { await browser.close(); s.closeAllConnections(); s.close(); }
});

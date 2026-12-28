// What a page asks for and where it goes: all of it is known and waited for, whatever way it was asked, and nothing is
// waited for that will never come.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { chromium } from 'playwright';
import { launchOptions } from '../../engine/browser.js';
import { side, SWEPT } from './drive.js';
import { Outside } from './outside.js';
import { Questions } from './questions.js';
import { Files, Ran } from './ran.js';
import { both, enter, go, look } from './walk.js';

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
$('stay').onclick = () => { save(); location.href = '/none'; };`,
};
const ENDS = { lazy: ['lazy 3'], again: ['read again'], two: ['two'], form: ['two'], save: ['two', 'POST /save the page was left'], kept: ['two'], stop: ['m2', 'POST /save it was called off'], read: ['m2'], newer: ['m2'], mail: ['m2'], stay: ['m2'] };

test('drive: a window that cannot be made says why, as the browser said it', async () => {
  await assert.rejects(side({ newContext: async () => { throw new Error('no room'); } }, { name: 'a', url: 'http://127.0.0.1:1/', ours: true }).window(), /no room/);   // (no browser is needed for this, and nothing goes without it)
});

test('drive: whatever a step asks for has come when it is over, nothing is waited for in vain, and a change that was given up is told', { skip: !!process.env.WRKR_SKIP_BROWSER, timeout: 240_000 }, async () => {
  const s = createServer((q, r) => { const p = q.url.split('?')[0]; setTimeout(() => { if (p === '/none') r.writeHead(204).end(); else r.setHeader('content-type', p.endsWith('.js') ? 'text/javascript' : p.endsWith('.svg') ? 'image/svg+xml' : 'text/html').end(FILES[p] ?? '<svg xmlns="http://www.w3.org/2000/svg" width="9" height="9"/>'); }, 60); }).listen(0, '127.0.0.1');
  await new Promise((ok) => s.once('listening', ok));
  const browser = await chromium.launch(launchOptions({ headless: true })), url = `http://127.0.0.1:${s.address().port}/`;
  try {
    const v = await side(browser, { name: 'one', url, ours: true, outside: new Outside() }).window(), seen = [], told = [], t0 = Date.now();
    // (What the browser said, for when it says something else on another computer.)
    for (const k of ['Network.requestWillBeSent', 'Network.responseReceived', 'Network.loadingFinished', 'Network.loadingFailed', 'Runtime.bindingCalled', 'Page.frameNavigated']) v.cdp.on(k, (e) => told.push([Date.now() - t0, k, e.requestId ?? e.frame?.loaderId ?? '', e.request ? `${e.request.method} ${e.request.url} ${e.type}` : e.payload ?? e.errorText ?? '']));
    for (const k of ['request', 'response', 'requestfinished', 'requestfailed']) v.page.on(k, (x) => told.push([Date.now() - t0, `page ${k}`, x.url()]));
    const step = async (name, f) => { const t = Date.now(); await f(); v.tell(); if (process.env.WRKR_DEBUG) console.log(`${name}: ${Date.now() - t} ms`); return [(await look([v]))[0].snap.lines[0], ...v.w.failed, ...v.w.gaveUp.map((x) => `${x.is.replace(url, '/')} ${x.how}`), ...(v.waits ? [`waits for ${v.waits}`] : []), ...[...v.open.values(), ...[...v.asked.values()].filter((x) => !x.answered).map((x) => x.is), ...v.unread.keys(), ...(v.leaving ? ['the next page'] : [])].map((x) => `still open: ${x}`)]; };
    for (const p of Object.keys(ENDS)) for (let n = 0; n < 2; n++) { assert.deepEqual(await step('open', () => enter(v, '/')), ['m2'], `opened for ${p}`); told.length = 0; seen.push([p, await step(p, () => go(v, { kind: 'click', path: `#${p}` }))]); if (JSON.stringify(seen.at(-1)[1]) !== JSON.stringify(ENDS[p])) console.log(`${p}: ${seen.at(-1)[1].join(' | ')}\n${told.map((x) => x.join(' ')).join('\n')}`); }
    assert.deepEqual(seen, Object.entries(ENDS).flatMap((x) => [x, x]), `in ${browser.version()}`);
  } finally { await browser.close(); s.closeAllConnections(); s.close(); }
});

// Chats and live pages read a stream that never ends. It is waited for once; then the page goes on, its timers too, and
// what is known of the stream is how much of it had come.
const LIVE = `<!doctype html><button id="read">Read</button><button id="tick">Tick</button><button id="limit">Limit</button><p id="t">still</p><p id="n">none</p><script>
const $ = (i) => document.getElementById(i);
$('read').onclick = async () => { const r = (await fetch('/news')).body.getReader(), d = new TextDecoder(); for (let all = ''; ;) { const x = await r.read(); if (x.done) break; $('n').textContent = all += d.decode(x.value); } };
$('limit').onclick = () => fetch('/late', { signal: AbortSignal.timeout(50) }).then(() => { $('t').textContent = 'in time'; }, (e) => { $('t').textContent = e.name; });
$('tick').onclick = () => setTimeout(() => { $('t').textContent = 'ticked'; }, 700);
</script>`;
test('drive: a stream that never ends holds nobody up for good', { skip: !!process.env.WRKR_SKIP_BROWSER, timeout: 240_000 }, async () => {
  const s = createServer((q, r) => { if (q.url === '/news') { r.setHeader('content-type', 'text/plain'); r.write('one '); setTimeout(() => r.write('two'), 80); } else if (q.url === '/late') setTimeout(() => r.end('late'), 400); else r.setHeader('content-type', 'text/html').end(LIVE); }).listen(0, '127.0.0.1');
  await new Promise((ok) => s.once('listening', ok));
  const browser = await chromium.launch(launchOptions({ headless: true })), url = `http://127.0.0.1:${s.address().port}/`;
  try {
    const v = await side(browser, { name: 'one', url, ours: true, outside: new Outside() }).window(), click = async (path) => { const t = Date.now(); await go(v, { kind: 'click', path }); v.tell(); return Date.now() - t; };
    // (a time limit of the app's own does not run out while a server is at work)
    await enter(v, '/'); await click('#limit'); assert.ok((await look([v]))[0].snap.lines.includes('in time'));
    await enter(v, '/'); await click('#read');
    assert.ok(await click('#tick') < 10_000);
    const [seen] = await look([v]);
    assert.deepEqual([seen.snap.lines.slice(-2), seen.waits, seen.hangs], [['ticked', 'one two'], 'GET http://app/news, 7 bytes in', []]);
  } finally { await browser.close(); s.closeAllConnections(); s.close(); }
});

// With GraphQL everything goes to one address: a question asked afterwards does not stand for a change that was called off.
const GRAPH = `<!doctype html><button id="lost">Lost</button><button id="newer">Newer</button><button id="ask">Ask</button><p id="t">here</p><script>
const send = (query, variables, signal) => fetch('/graphql', { method: 'POST', body: JSON.stringify({ query, variables }), signal }).catch(() => {}), save = 'mutation Save($n: Int) { save(n: $n) }';
const off = () => { const c = new AbortController(); send(save, { n: 1 }, c.signal); c.abort(); };
document.getElementById('lost').onclick = () => { off(); send('query { all }'); };
document.getElementById('newer').onclick = () => { off(); send(save, { n: 2 }); };
document.getElementById('ask').onclick = () => { send('query { all }'); };
</script>`;
test('drive: a change that was called off is lost, whatever is asked after it at the same address', { skip: !!process.env.WRKR_SKIP_BROWSER, timeout: 240_000 }, async () => {
  const s = createServer((q, r) => { if (q.method === 'POST') r.setHeader('content-type', 'application/json').end('{}'); else r.setHeader('content-type', 'text/html').end(GRAPH); }).listen(0, '127.0.0.1');
  await new Promise((ok) => s.once('listening', ok));
  const browser = await chromium.launch(launchOptions({ headless: true })), url = `http://127.0.0.1:${s.address().port}/`;
  try {
    const v = await side(browser, { name: 'one', url, ours: true, outside: new Outside() }).window(), given = async (path) => { await enter(v, '/'); await go(v, { kind: 'click', path }); return [v.w.gaveUp.map((x) => x.how), v.posted]; };
    assert.deepEqual(await given('#lost'), [['it was called off'], true]);
    assert.deepEqual(await given('#newer'), [[], true], 'the same change with a newer value stands for it');
    assert.deepEqual(await given('#ask'), [[], false], 'a question changes nothing');
  } finally { await browser.close(); s.closeAllConnections(); s.close(); }
});

// What the browser does while a page is being left. Several things in drive.js stand on it, so it is measured here: a page
// answers nothing from the moment the next one is asked for, until that one is there; before that it can be asked while it
// stands still. When a browser does this differently one day, this says so.
const LEAVING = `<!doctype html><button id="go">Go</button><script src="/last.js"></script>`;
test('drive: a page that is being left answers nothing, and what ran on it last is known all the same', { skip: !!process.env.WRKR_SKIP_BROWSER, timeout: 240_000 }, async () => {
  const s = createServer((q, r) => { if (q.url === '/last.js') r.setHeader('content-type', 'text/javascript').end("function last() { location.href = '/next'; }\ndocument.getElementById('go').onclick = last;"); else r.setHeader('content-type', 'text/html').end(q.url === '/next' ? '<!doctype html><p>next</p>' : LEAVING); }).listen(0, '127.0.0.1');
  await new Promise((ok) => s.once('listening', ok));
  const browser = await chromium.launch(launchOptions({ headless: true })), url = `http://127.0.0.1:${s.address().port}/`;
  try {
    // the browser alone: the next page is held back, and the one that is left is asked something
    const page = await browser.newPage(), cdp = await page.context().newCDPSession(page); let held; const asked = new Promise((ok) => { held = ok; });
    await page.route('**/next', (route) => held(route)); await page.goto(url); await page.click('#go', { noWaitAfter: true });
    const route = await asked, answer = cdp.send('Runtime.evaluate', { expression: '1 + 1' }).then(() => 'answered', () => 'failed'), first = await Promise.race([answer, new Promise((ok) => setTimeout(ok, 1500, 'silent'))]);
    await route.continue(); const then = await Promise.race([answer, new Promise((ok) => setTimeout(ok, 5000, 'silent'))]);
    console.log(`A page that is being left, in ${browser.version()}: ${first} while the next one is held back, ${then} after it`);
    assert.equal(first, 'silent'); await page.close();
    // and the check: what ran just before is known, however often
    const v = await side(browser, { name: 'one', url, ours: true, outside: new Outside() }).window();
    for (let n = 0; n < 5; n++) { await enter(v, '/'); await v.coverage(); await go(v, { kind: 'click', path: '#go' }); assert.ok((await v.coverage()).some((x) => x.functions.some((f) => f.functionName === 'last' && f.ranges[0].count === 1)), `time ${n + 1}`); }
  } finally { await browser.close(); s.closeAllConnections(); s.close(); }
});

// Playwright tells its own questions that a page went down, and not those of a connection somebody else opened to it.
test('drive: a page that goes down leaves nobody waiting for its answer, and what it was asked is asked of the next one', { skip: !!process.env.WRKR_SKIP_BROWSER, timeout: 120_000 }, async () => {
  const s = createServer((q, r) => { r.setHeader('content-type', q.url === '/a.js' ? 'text/javascript' : 'text/html').end(q.url === '/a.js' ? CLICKS : '<!doctype html><button id="b">More</button><p id="t">0</p><script src="/a.js"></script>'); }).listen(0, '127.0.0.1');
  await new Promise((ok) => s.once('listening', ok));
  const browser = await chromium.launch(launchOptions({ headless: true })), url = `http://127.0.0.1:${s.address().port}/`;
  try {
    const line = CLICKS.split('\n').findIndex((l) => l.includes('n > 1')) + 1, ran = new Ran(new Map([['a.js', { head: new Set([line]) }]]), 'head', new Files(['a.js'], () => CLICKS)), col = CLICKS.split('\n')[line - 1].indexOf('n > 1') + 1;
    ran.questions = new Questions(() => CLICKS); ran.questions.add([{ path: 'a.js', code: 'n > 1', line, col, endLine: line, endCol: col + 5 }]);
    const app = side(browser, { name: 'head', url, ours: true, ran, aim: { cuts: [0, 1], words: [], values: [] }, ears: null, outside: new Outside() }), first = await app.window();
    await enter(first, '/');
    // It goes down while two are waiting: one who asked, and all who read what runs, which goes in one line for all windows.
    const send = first.cdp.send, over = (p) => Promise.race([p.then(() => 'answered', () => 'ended'), new Promise((ok) => setTimeout(() => ok('waits for good'), 20_000))]), asked = over(first.cdp.send('Runtime.evaluate', { expression: 'new Promise(() => {})', awaitPromise: true }));
    first.page.goto('chrome://crash').catch(() => {});
    assert.equal(await asked, 'ended'); assert.equal(first.stuck, true); assert.equal(await over(send.call(first.cdp, 'Profiler.takePreciseCoverage')), 'ended', 'nor is a new question kept');
    assert.equal(await over(go(first, { kind: 'click', path: '#b' })), 'ended'); await app.back(first);
    const next = await app.window(); assert.notEqual(next, first); await enter(next, '/');
    for (const n of [1, 2]) { await go(next, { kind: 'click', path: '#b' }); const [seen] = await look([next]); assert.ok(seen.snap.lines.includes(String(n))); assert.equal(seen.hold.told[0]?.[1], n > 1, 'and there it is asked and answered'); }
  } finally { await browser.close(); s.closeAllConnections(); s.close(); }
});

test('drive: a way is broken off between two of its steps when the time is over, and shows nothing then', { skip: !!process.env.WRKR_SKIP_BROWSER, timeout: 120_000 }, async () => {
  let hits = 0;
  const s = createServer((q, r) => { if (q.url === '/hit') hits++; r.setHeader('content-type', 'text/html').end('<!doctype html><button id="b" onclick="fetch(\'/hit\', { method: \'POST\' })">More</button>'); }).listen(0, '127.0.0.1');
  await new Promise((ok) => s.once('listening', ok));
  const browser = await chromium.launch(launchOptions({ headless: true })), app = side(browser, { name: 'one', url: `http://127.0.0.1:${s.address().port}/`, ours: true, outside: new Outside() }), way = Array(5).fill({ kind: 'click', path: '#b', text: 'More' });
  try {
    let asked = 0; const r = await both([app], '/', way, { cause: false, left: () => (asked++ < 2 ? 1 : 0) });
    assert.deepEqual([r.over, r.ends, hits], [true, [null], 2]);
    const all = await both([app], '/', way, { cause: false }); assert.deepEqual([all.over, !!all.ends[0], hits], [undefined, true, 7]);
  } finally { await browser.close(); s.closeAllConnections(); s.close(); }
});

// What a worker's own script has come to is said to the worker and not to the page; and one that is only told something never answers.
test('drive: nobody waits for the script of a worker that is there, and once only for one that never answers', { skip: !!process.env.WRKR_SKIP_BROWSER, timeout: 240_000 }, async () => {
  const js = { '/draws.js': "onmessage = (e) => { const x = e.data.getContext('2d'), on = () => { x.fillRect(0, 0, 5, 5); requestAnimationFrame(on); }; on(); };", '/adds.js': 'onmessage = (e) => postMessage(e.data + 1);' };
  const page = (more) => `<!doctype html><p id="t"></p><canvas id="c"></canvas><script>${more}</script>`, adds = "w.onmessage = (e) => { document.getElementById('t').textContent = 'got ' + e.data; }; w.postMessage(1);";
  const html = { '/idle': page("new Worker('/adds.js');"), '/file': page(`const w = new Worker('/adds.js'); ${adds}`), '/text': page(`const w = new Worker(URL.createObjectURL(new Blob([${JSON.stringify(js['/adds.js'])}]))); ${adds}`), '/draws': page("const o = document.getElementById('c').transferControlToOffscreen(); new Worker('/draws.js').postMessage(o, [o]);"),
    '/drawn': page(`const o = document.getElementById('c').transferControlToOffscreen(), at = URL.createObjectURL(new Blob([${JSON.stringify(js['/draws.js'])}])); new Worker(at).postMessage(o, [o]); URL.revokeObjectURL(at);`) };
  const s = createServer((q, r) => { r.setHeader('content-type', js[q.url] ? 'text/javascript' : 'text/html').end(js[q.url] ?? html[q.url] ?? ''); }).listen(0, '127.0.0.1');
  await new Promise((ok) => s.once('listening', ok));
  const browser = await chromium.launch(launchOptions({ headless: true })), url = `http://127.0.0.1:${s.address().port}`, app = side(browser, { name: 'one', url, ours: true });
  try {
    const v = await app.window();
    for (const [path, says] of [['/idle', ''], ['/file', 'got 2'], ['/text', 'got 2'], ['/draws', ''], ['/draws', '']]) {
      const t = Date.now(); await enter(v, path); const ms = Date.now() - t, [seen] = await look([v]); v.tell();
      console.log(`A worker, ${path}: ${ms} ms`); assert.deepEqual([path, seen.snap.lines.join(), [...app.never], v.waits], [path, says, [], '']);
    }
    assert.deepEqual([...app.dumb], [`${url}/draws.js`]);
    // (who answered is waited for, whoever else is silent; and the silent one has had its three seconds)
    let silenced = 0; const ev = v.ev.bind(v); v.ev = (f, x) => { if (/silence\(\)/.test(String(f))) silenced = Date.now(); return ev(f, x); };
    const asked = v.waiting.bind(v); let first = 0; v.waiting = (p) => { const l = asked(p); if (l.join() === 'a worker') first ||= Date.now(); return l; };
    await enter(v, '/draws'); assert.ok(silenced && silenced - first < 3000, 'not waited for again');
    // (one made of a text has another address each time, and is the same all the same)
    const took = []; for (let i = 0; i < 2; i++) { silenced = first = 0; await enter(v, '/drawn'); v.tell(); took.push(silenced - first); }
    assert.ok(took[0] >= 3000 && took[1] < 3000, `made of a text: ${took}`);
  } finally { await browser.close(); s.closeAllConnections(); s.close(); }
});
const CLICKS = `let n = 0;
function more() {
  n++;
  if (n > 1) document.title = 'more';
  document.getElementById('t').textContent = n;
}
document.getElementById('b').onclick = more;
`;

// The browser holds every function it counts, and with it the page that is from. Letting go of them must lose nothing of
// what is counted: not what runs as a page begins, not in a page that was to be left and stayed, and not when one goes back.
test('drive: the pages that are gone are let go of, and what runs is counted as before', { skip: !!process.env.WRKR_SKIP_BROWSER, timeout: 240_000 }, async () => {
  const code = `const says = (t) => { document.getElementById('t').textContent = t; }, names = Object.getOwnPropertyNames(window);
let n = 0;
function begins(first) { if (first) { says('begun'); } else { says('never'); } return first ? 1 : 2; }
if (begins(true) > 1) { says('never'); }
function more() { n++; if (n > 1) { says('more'); } else { says('one'); } }
document.getElementById('b').onclick = more;
document.getElementById('k').onclick = () => says(JSON.stringify(names));
addEventListener('pageshow', (e) => { if (e.persisted) says('kept'); });
if (location.search === '?asks') addEventListener('beforeunload', (e) => { e.preventDefault(); });
`;
  const page = '<!doctype html><button id="b">More</button><button id="k">Names</button><a id="two" href="/two">Two</a><a id="file" href="/file">File</a><a id="none" href="/none">None</a><p id="t"></p><script src="/a.js"></script>';
  const s = createServer((q, r) => {
    if (q.url === '/none') return r.writeHead(204).end();
    if (q.url === '/file') r.setHeader('content-disposition', 'attachment; filename="a.txt"');
    r.setHeader('content-type', q.url === '/a.js' ? 'text/javascript' : q.url === '/file' ? 'text/plain' : 'text/html').end(q.url === '/a.js' ? code : q.url === '/file' ? 'a' : q.url === '/two' ? '<!doctype html><p>two</p>' : page);
  }).listen(0, '127.0.0.1');
  await new Promise((ok) => s.once('listening', ok));
  const browser = await chromium.launch(launchOptions({ headless: true, args: SWEPT })), url = `http://127.0.0.1:${s.address().port}/`, click = (id) => ({ kind: 'click', path: `#${id}`, text: id });
  const counted = async (v) => (await v.coverage()).filter((x) => x.url.endsWith('/a.js')).flatMap((x) => x.functions).map((f) => `${f.functionName}@${f.ranges.map((r) => `${r.startOffset}-${r.endOffset}:${r.count}`).join(',')}`).sort();
  const pages = async (v) => { await v.cdp.send('HeapProfiler.collectGarbage'); await v.cdp.send('Performance.enable'); return (await v.cdp.send('Performance.getMetrics')).metrics.find((m) => m.name === 'Documents').value; };
  try {
    const v = await side(browser, { name: 'one', url, ours: true }).window(), asked = await side(browser, { name: 'two', url }).window();
    await enter(v, '/'); const first = await counted(v); let early;
    assert.ok(first.some((f) => /^begins@.*:1,.*:0/.test(f)), 'which part of a function ran as the page began');
    for (let i = 1; i <= 30; i++) { await go(v, { kind: 'reload' }); assert.deepEqual(await counted(v), first, `load ${i}`); if (i === 3) early = await pages(v); }
    const late = await pages(v); console.log(`Pages held after 3 loads ${early}, after 30 ${late}`); assert.ok(late <= early, `${early} pages after 3 loads, ${late} after 30`);
    const pressed = async (w) => { await counted(w); await go(w, click('b')); const one = await counted(w); await go(w, click('b')); return [one, await counted(w)]; };
    const [one, two] = await pressed(v); assert.ok(one.join() !== two.join(), 'the two ways of its condition');
    for (const [w, path, id] of [[v, '/', 'file'], [v, '/', 'none'], [asked, '/?asks', 'two']]) {
      await enter(w, path); await go(w, click(id));
      assert.equal(new URL(w.page.url()).pathname, '/', `${id}: the page is still there`);
      assert.deepEqual(await pressed(w), [one, two], `${id}: counted as before in the page that stayed`);
    }
    await enter(v, '/'); await go(v, click('two')); await counted(v); await go(v, { kind: 'back' });
    assert.deepEqual(await counted(v), first, 'back'); assert.equal(await v.page.locator('#t').textContent(), 'begun');
    // What the app can see of all this: no name that is not there without us, but for our own.
    await go(v, click('k')); const names = JSON.parse(await v.page.locator('#t').textContent());
    const plain = await chromium.launch(launchOptions({ headless: true }));
    try { const p = await plain.newPage(); await p.goto(url); const had = new Set(await p.evaluate('names')); assert.deepEqual(names.filter((k) => !had.has(k) && !/^__(wrkr|flows|pw|playwright)/.test(k)), []); } finally { await plain.close(); }
  } finally { await browser.close(); s.closeAllConnections(); s.close(); }
});

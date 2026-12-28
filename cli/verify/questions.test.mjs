// What is asked of a running program, with the browser's own engine beside it: node in a process of its own is the page.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Count, failing, forkOf } from './forks.js';
import { HOLD_SCRIPT } from './held.js';
import { Questions, deskOf } from './questions.js';
import { Files, Ran } from './ran.js';
import { wholeOf } from './trial.js';
import { keyOf } from './wish.js';

const CODE = `const own = Reflect.get; const other = [0, 0], look = (i = 0) => { if (Reflect.get !== own) other[i]++; };
let effect = null; const seen = [], track = (k) => { if (effect) seen.push(k); };
const state = new Proxy({ count: 5, rows: [1, 2] }, { get(o, k, r) { track(k); return Reflect.get(o, k, r); } });
const prices = [5, 12].values(), next = /a/g, word = 'banana', cart = { asked: 0, get n() { this.asked++; return 3; } }, rows = [{ n: 1 }, { n: 4 }], charged = [];
const drawn = []; let drawing = false; const shown = { get left() { if (drawing) drawn.push('left'); return 7; } };
function draw(n) {
  if (shown.left > 6) n++;
  return n;
}
const good = (r) => r.n > 1, charge = (r) => charged.push(r) > 0;
let open = true;
function page(n) {
  Promise.resolve().then(() => look());
  if (open === true) n++;
  if (state.count > 3) n++;
  look();
  if (state.rows.length > 1) n++;
  if (rows.some((r) => r.n > 3)) n++;
  if (good(rows[1])) n++;
  let k = n;
  if (n < 0) {
    if ([...prices].length > 1) k++;
    if (cart.n > 2) k++;
    if (next.test(word)) k++;
    if (rows.every(charge)) k++;
  }
  return k;
}
const till = { sum: 3, get many() { return over(this.sum); } };
function over(n) {
  if (n > 2) return 'many';
  return 'few';
}
function pay(n) {
  if (n < -1) {
    if (till.many === 'few') n++;
  }
  return n;
}
const cartOf = (kind) => ({ kind, items: [{ n: 1, note: null }, { n: kind.length }], until: new Date(5), by: new Map([['a', 1]]) }), odd = { get kind() { return 'odd'; } };
function shows(cart) {
  if ([...cart.kind].length > 4 && cart.until instanceof Map) return 4;
  if (cart.kind === 'gift') return 1;
  if (cart.items.filter((i) => i.n > 2).length > 0 && cart.items[0].note?.text.length !== 3) return 2;
  if (\`\${cart.kind.trim()} \${cart.by.get('a')}\` === 'no 1') return 3;
  return 0;
}
globalThis.often = (l) => { let n = 0; for (const [i, kind] of l) for (let k = 0; k < i; k++) n += shows(kind === 'odd' ? odd : cartOf(kind)); return n; };
function strict(x) {
  if (x.a.b) x.c = 1;
}
Object.assign(globalThis, { pay, over, strict: (x) => { try { strict(x); } catch { x.d = 1; } } });
globalThis.go = (n, set = true) => { open = set; return page(n); };
globalThis.paint = () => { drawing = true; try { return draw(0); } finally { drawing = false; } };
globalThis.is = () => JSON.stringify([[...prices], cart.asked, next.lastIndex, charged.length, rows.length, drawn.length]);
globalThis.others = () => [...other, Reflect.get === own];
let turn = 0; globalThis.turns = () => turn;
setInterval(() => { turn++; look(1); }, 0);
globalThis.soon = () => { setTimeout(() => { globalThis.came = go(0); }, 0); };   // as an app does: in a turn of its own
`;

/** Node runs the page, once it is told to. (Not by standing still before its first line: node 22.2 falls over there now and then.) with(url): what is done with it. */
async function paged(then) {
  const dir = mkdtempSync(join(tmpdir(), 'wrkr-asks-')), file = join(dir, 'page.cjs'); writeFileSync(file, CODE); writeFileSync(join(dir, 'begin.cjs'), "globalThis.begin = () => { require('./page.cjs'); }; setInterval(() => {}, 1000);");
  const child = spawn(process.execPath, ['--inspect=127.0.0.1:0', join(dir, 'begin.cjs')], { stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true });
  try {
    await then(await new Promise((ok, no) => { let text = ''; child.stderr.on('data', (b) => { text += b; const m = /ws:\/\/\S+/.exec(text); if (m) ok(m[0]); }); child.once('exit', () => no(new Error(text))); }));
  } finally { child.kill(); await new Promise((ok) => { if (child.exitCode !== null || child.signalCode !== null) ok(); else child.once('exit', ok); }); rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); }
}
/** One that talks to it, as the walk does. */
async function talk(url) {
  const ws = new WebSocket(url), waits = new Map(), on = new Map(); let id = 0;
  await new Promise((ok, no) => { ws.onopen = ok; ws.onerror = no; });
  const cdp = { on: (n, f) => on.set(n, [...on.get(n) ?? [], f]), send: (method, params = {}) => new Promise((ok, no) => { waits.set(++id, [ok, no]); ws.send(JSON.stringify({ id, method, params })); }) };
  ws.onmessage = ({ data }) => { const m = JSON.parse(data); if (!m.id) { for (const f of on.get(m.method) ?? []) f(m.params); return; } const [ok, no] = waits.get(m.id); waits.delete(m.id); if (m.error) no(new Error(m.error.message)); else ok(m.result); };
  const gone = new Promise((ok) => { ws.onclose = ok; }), run = async (expression) => { const r = await cdp.send('Runtime.evaluate', { expression, returnByValue: true }); assert.equal(r.exceptionDetails, undefined, JSON.stringify(r.exceptionDetails)); return r.result.value; };
  return { cdp, run, close: () => { ws.close(); return gone; } };
}
/** The page with its first lines run, and what is held in it. stopped(e): it stands still. */
async function begun(url, stopped) {
  const { cdp, run, close } = await talk(url), read = new Promise((ok) => cdp.on('Debugger.scriptParsed', (e) => { if (e.url.endsWith('page.cjs')) ok(e); }));
  cdp.on('Debugger.paused', async (e) => { await stopped(e, cdp).catch(() => {}); await cdp.send('Debugger.resume'); });
  await cdp.send('Runtime.enable'); await cdp.send('Debugger.enable');
  await run(`globalThis.window = globalThis; globalThis.Node = class {}; globalThis.Event = class {}; ${HOLD_SCRIPT({ cuts: [0, 1], words: [], values: [] })}`);
  while (await run('typeof begin') !== 'function') await new Promise((ok) => setTimeout(ok, 20));
  await run('begin()'); const meta = await read;
  const q = new Questions(() => CODE), add = async (nodes) => { q.add(nodes); await q.put(cdp, meta, { owner: async () => ({ map: null, path: 'page.cjs' }) }); };
  return { cdp, run, close, q, add, meta };
}
const LINES = CODE.split('\n'), at = (code, more = {}) => { const line = LINES.findIndex((l) => l.includes(`if (${code})`)) + 1, col = LINES[line - 1].indexOf(code) + 1; return { path: 'page.cjs', code, line, col, endLine: line, endCol: col + code.length, ...more }; };

test('a question to the page changes nothing there: what would is not asked, and everything else is', { timeout: 60_000 }, async () => {
  await paged(async (url) => {
    let stops = 0;
    const { cdp, run, close, q, add } = await begun(url, async (e, cdp) => { if (e.hitBreakpoints?.length) stops++; await deskOf(cdp).stopped(e); });
    const calm = ['open === true', 'state.count > 3', 'state.rows.length > 1', 'rows.some((r) => r.n > 3)'], once = 'good(rows[1])', no = ['[...prices].length > 1', 'cart.n > 2', 'next.test(word)', 'rows.every(charge)'], drawn = 'shown.left > 6';
    const nodes = [...calm.map((c) => at(c)), at(once, { runs: true }), ...[...no, drawn].map((c) => at(c))], key = Object.fromEntries(nodes.map((n) => [n.code, keyOf(n)]));
    await add(nodes);
    const look = async () => { await deskOf(cdp).look(); return new Map((await run('__wrkrHold.look()')).told.map(([k, ...x]) => [k, x])); };
    assert.equal(await run('go(0)'), 5); let told = await look();
    assert.deepEqual(calm.map((c) => told.get(key[c])?.[0]), [true, true, true, true]); assert.equal(told.get(key[once])?.[0], true);
    assert.deepEqual([[...q.refused].sort(), no.map((c) => told.has(key[c]))], [no.map((c) => key[c]).sort(), [false, false, false, false]], 'named as what cannot be known');
    // What writes down who reads it while it draws: as what it came out there is not known, and what it is now is
    for (const n of [1, 2]) { assert.equal(await run('paint()'), 1); assert.deepEqual((await look()).get(key[drawn])?.slice(0, 2), [true, false]); assert.equal(q.refused.has(key[drawn]) && !q.never.has(key[drawn]), true, `time ${n}`); }
    // What was asked is known later without the page running again; what may run code of the project is as it was
    await run('go(0)'); await run('state => 0'); assert.ok(stops >= 2); told = await look(); assert.equal(told.get(key[once])?.[0], true);
    assert.equal(await run('is()'), '[[5,12],0,0,0,2,2]', 'nothing was touched, but by what the page itself draws');
    assert.deepEqual(await run('others()'), [0, 0, true], 'no line of the page has met another Reflect.get');
    await close();
  });
});

test('a line that runs very often: what lies there as a value is read where it stands; the page stops once for each place, to take what asks away, and nothing is taken away or put anew while it runs', { timeout: 60_000 }, async () => {
  await paged(async (url) => {
    let stops = 0, stands = false; const running = [], taken = [];
    const { cdp, run, close, add } = await begun(url, async (e, cdp) => { if (e.hitBreakpoints?.length) stops++; stands = true; await deskOf(cdp).stopped(e); stands = false; });
    cdp.send = ((send) => (method, x) => { if (method === 'Debugger.removeBreakpoint') (stands ? taken : running).push(x.breakpointId); return send(method, x); })(cdp.send);
    const code = ['[...cart.kind].length > 4', 'cart.until instanceof Map', "cart.kind === 'gift'", 'cart.items.filter((i) => i.n > 2).length > 0', 'cart.items[0].note?.text.length !== 3', "`${cart.kind.trim()} ${cart.by.get('a')}` === 'no 1'"], line = (c) => { const i = LINES.findIndex((l) => l.includes(c)), col = LINES[i].indexOf(c) + 1; return { path: 'page.cjs', code: c, line: i + 1, col, endLine: i + 1, endCol: col + c.length }; }, nodes = code.map(line);
    const whole = { ...line('cart.kind'), whole: true }, all = { ...line('cart.items'), whole: true };
    await add([...nodes, whole, all]);
    const look = async () => { await deskOf(cdp).look(); const r = await run('__wrkrHold.look()'); return { told: new Map(r.told.map(([k, ...x]) => [k, x[0]])), whole: Object.fromEntries(r.whole), cut: r.cut }; };
    assert.equal(await run("often(Array.from({ length: 999 }, (_, i) => [1, ['gift', 'books', 'no'][i % 3]]))"), 333 * (1 + 2 + 3));
    const seen = await look();
    const places = stops; assert.ok(places > 0 && places <= deskOf(cdp).spots.size); assert.deepEqual([taken.length, running, seen.whole[wholeOf(whole)]], [places, [], ['"gift"', '"books"', '"no"']]);
    // It goes on running, and stops no more; and another question where one is asked already comes in while it stands, too.
    await run("often([[999, 'gift']])"); assert.equal(stops, places);
    await deskOf(cdp).again(); taken.length = 0; const first = { ...line('cart.items[0]'), whole: true }; await add([first]); assert.ok(taken.length > 0); assert.deepEqual(running, []);
    await run("often([[1, 'gift']])"); assert.deepEqual((await look()).whole[wholeOf(first)], ['{["n"]:1,["note"]:null}']); assert.equal(seen.whole[wholeOf(all)].length, 3);
    assert.deepEqual(nodes.map((n) => seen.told.get(keyOf(n))), [false, false, false, false, true, true]);
    // what is worked out by code of the app when it is read is not read like that: there the page stops, and the browser does it
    await deskOf(cdp).again();
    assert.equal(await run("often([[1, 'odd']])").catch(() => 'threw'), 'threw'); assert.equal(stops, places + 1);
    // too often to look at each: that is said, and where it ended
    assert.match(seen.cut.join(), /the first 200 times it ran after a step/);
    // A proxy is known however it was made, and `Proxy` is for the app what it was
    const own = await run(`(() => { let traps = 0; const h = { get: () => { traps++; return 1; } }, how = (p) => { try { __wrkrHold.r.get(p, 'a'); return 'read'; } catch (e) { return e === __wrkrHold.r.NO ? 'left' : String(e); } }, lies = Object.getOwnPropertyDescriptor(Proxy, 'revocable');
      return [how(new Proxy({}, h)), how(Proxy.revocable({}, h).proxy), how(lies.value({}, h).proxy), how(Reflect.construct(Proxy, [{}, h])), how({ __proto__: new Proxy({}, h) }), how({ a: 1 }), traps, Proxy.name, Proxy.length, 'prototype' in Proxy, Proxy.revocable.name, lies.value === Proxy.revocable, /native code/.test(Proxy), (() => { try { return Proxy({}, {}); } catch (e) { return e.name; } })(), Object.getOwnPropertyDescriptor(window, 'Proxy').enumerable]; })()`);
    assert.deepEqual(own, ['left', 'left', 'left', 'left', 'left', 'read', 0, 'Proxy', 2, false, 'revocable', true, true, 'TypeError', false]);
    // The language's own, but not as it was: that is code of the app now, and so is what goes on from where it was
    for (const [change, k] of [["globalThis.old = RegExp.prototype.exec; RegExp.prototype.exec = function (t) { globalThis.ran = (globalThis.ran ?? 0) + 1; return old.call(this, t); }", 'gift'], ["RegExp.prototype.exec = old; globalThis.r = /g/g; r.test('gg')", 'gift']]) {
      await run(change); assert.equal(await run(`(() => { try { __wrkrHold.r.call('${k}', 'replace', [globalThis.r ?? /g/, '']); return 'ran'; } catch (e) { return e === __wrkrHold.r.NO ? 'left' : String(e); } })()`), 'left');
    }
    assert.deepEqual(await run('[globalThis.ran ?? 0, r.lastIndex]'), [0, 1]);
    const read = (x) => run(`(() => { try { return __wrkrHold.r.${x}; } catch (e) { return e === __wrkrHold.r.NO ? 'left' : String(e); } })()`);
    assert.deepEqual([await read('each([1, 2])'), await read('each(new Set([1]).values())'), await read('kind([], Array)'), await read('kind(1, Number)'), await read('kind({}, class { static [Symbol.hasInstance]() { globalThis.ran = 1; } })'), await read('kind(new Proxy({}, {}), Map)'), await read('kind({}, Map.bind(null))')], [[1, 2], 'left', true, false, 'left', 'left', 'left']);
    await run("String.prototype[Symbol.iterator] = function* () { globalThis.ran = 1; yield 1; }"); assert.deepEqual([await read("each('ab')"), await run('globalThis.ran ?? 0')], ['left', 0]);
    await close();
  });
});

test('a page that does not answer has said nothing: the next one is asked, and everything is asked there', { timeout: 60_000 }, async () => {
  // Whichever question it is that the first page leaves unanswered. What waits for one of them waits in one line with all that comes after.
  for (const mute of ['Debugger.getScriptSource', 'Debugger.getPossibleBreakpoints']) {
    const q = new Questions(() => CODE), node = at('open === true'), put = [], shapes = at('n > 2'), meta = { hash: 'h', url: 'http://x/page.cjs', scriptId: '1', startLine: 0, startColumn: 0 }, start = CODE.indexOf('open === true');
    const ran = new Ran(new Map([['page.cjs', { head: new Set([node.line]) }]]), 'head', new Files(['page.cjs'], () => CODE)), found = [];
    q.add([node]); q.watch([{ test: shapes }]);
    const page = (dead) => ({ on: () => {}, send: async (method, x) => { if (dead && method === mute) throw new Error('page went down'); if (method === 'Debugger.getScriptSource') return { scriptSource: CODE }; if (method === 'Debugger.getPossibleBreakpoints') return { locations: [{ lineNumber: node.line - 1, columnNumber: 2 }] }; if (method === 'Debugger.setBreakpointByUrl') { put.push(dead); return { breakpointId: '1' }; } return {}; } });
    for (const dead of [true, false]) { const cdp = page(dead); await q.put(cdp, meta, ran); found.push((await ran.places(cdp, meta)).length); }
    assert.ok(start > 0); assert.deepEqual([put.includes(false), found.at(-1), q.tells(forkOf({ test: shapes })).ways.length > 0], [true, 1, true], mute);
  }
});

test('which way a condition went is what the app did: what only a question ran is not seen, nor what failed on the way', { timeout: 60_000 }, async () => {
  await paged(async (url) => {
    let count = null, apart = true, asked = 0;
    const { cdp, run, close, q, add, meta } = await begun(url, async (e, cdp) => { if (failing(e)) return count?.failed(e); if (!e.hitBreakpoints?.length) return null; asked++; const ask = () => deskOf(cdp).stopped(e); return apart ? count.aside(ask) : ask(); });
    await cdp.send('Profiler.enable'); await cdp.send('Profiler.startPreciseCoverage', { callCount: true, detailed: true });
    count = new Count(cdp, async () => (await cdp.send('Profiler.takePreciseCoverage')).result); await count.begin(true);
    const tests = ['n > 2', 'n < -1', 'x.a.b'].map((c) => at(c)), name = Object.fromEntries(tests.map((test) => [forkOf({ test }), test.code])); q.watch(tests.map((test) => ({ test }))); await add([at("till.many === 'few'")]);
    const went = async (code) => { await count.read(); count.fallen(); await run(code); const l = await count.read(); return q.went(meta, l.find((s) => s.scriptId === meta.scriptId)?.functions ?? [], count.fallen()?.filter((x) => x.scriptId === meta.scriptId) ?? null).map(([k, is]) => `${name[k]}: ${is}`); };
    assert.deepEqual(await went('pay(0)'), ['n < -1: false']); assert.equal(asked, 1, 'it was asked, and that ran the getter');
    apart = false; assert.deepEqual(await went('pay(0)'), ['n > 2: true', 'n < -1: false'], 'as the browser counts it'); apart = true;
    assert.deepEqual(await went('pay(-2)'), ['n > 2: true', 'n < -1: true']); assert.deepEqual(await went('over(1)'), ['n > 2: false']);
    assert.deepEqual(await went('strict({})'), [], 'it failed, and did not come out at all'); assert.deepEqual(await went('strict({ a: {} })'), ['x.a.b: false']); assert.deepEqual(await went('strict({ a: { b: 1 } })'), ['x.a.b: true']);
    assert.deepEqual(await went('strict({ a: {} }), strict({})'), ['x.a.b: false'], 'one of two failed');
    assert.deepEqual(await went('for (let i = 0; i < 60; i++) strict({})'), []); assert.deepEqual(await went('strict({ a: {} })'), ['x.a.b: false'], 'too often to look at each is not known, and only that once');
    await close();
  });
});

// What reads a proxy is put into the page while it stands still. Whatever becomes of the question, it is gone before the page goes on.
const ENDS = {
  'the question fails': (cdp) => { cdp.send = ((send) => (method, x) => (x?.throwOnSideEffect ? Promise.reject(new Error('no')) : send(method, x)))(cdp.send); },
  'the question is cut': (cdp) => { cdp.send = ((send) => (method, x) => send(method, x?.throwOnSideEffect ? { ...x, throwOnSideEffect: false, expression: 'for (;;) ;', timeout: 50 } : x))(cdp.send); },
  'the connection goes': null,
};
for (const [how, broken] of Object.entries(ENDS)) for (const rest of [false, true]) {
  test(`${how} ${rest ? 'at rest' : 'where the code stands'}: the page has its own Reflect.get again`, { timeout: 60_000 }, () => paged(async (url) => {
    let stood = null, ends = false;
    const over = new Promise((ok) => { stood = ok; }), p = await begun(url, async (e, cdp) => {
      if (!ends) return deskOf(cdp).stopped(e);
      const there = await cdp.send('Debugger.evaluateOnCallFrame', { callFrameId: e.callFrames[0].callFrameId, expression: 'Reflect.get !== own', returnByValue: true });
      const said = broken ? (broken(cdp), await deskOf(cdp).stopped(e)) : (await p.close(), true);
      stood([there.result.value, !!e.hitBreakpoints?.length, said]);
    });
    await p.add([at('state.count > 3')]); await p.run('go(0)'); ends = true;
    p.run(rest ? '__wrkrHold.stand()' : 'soon()').catch(() => {});
    assert.deepEqual(await over, [true, !rest, true], 'it stood where it should, there it was another, and it said that it has its own again');
    const { run, close } = broken ? p : await talk(url);
    // (It is asked at two places. Whoever looks before it is through may find it standing at the second, and then it is as it should be that it has another.)
    // (Its timers run only when it is through.)
    const turns = await run('turns()'); while (await run('turns()') < turns + 2) await new Promise((ok) => setTimeout(ok, 20));
    // (Who breaks off while the page stands at a question leaves it to the page: that puts its own back when what it was at is done.)
    assert.deepEqual(await run('others()'), [!broken && !rest ? 2 : 0, 0, true]);
    if (!rest) assert.equal(await run('came'), 5, 'and it did what it does');
    await close();
  }));
}

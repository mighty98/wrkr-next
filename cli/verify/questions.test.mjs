// What is asked of a running program, with the browser's own engine beside it: node in a process of its own is the page.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { HOLD_SCRIPT } from './held.js';
import { Questions, deskOf } from './questions.js';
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
globalThis.go = (n, set = true) => { open = set; return page(n); };
globalThis.paint = () => { drawing = true; try { return draw(0); } finally { drawing = false; } };
globalThis.is = () => JSON.stringify([[...prices], cart.asked, next.lastIndex, charged.length, rows.length, drawn.length]);
globalThis.others = () => [...other, Reflect.get === own];
setInterval(look, 0, 1);
`;

/** Node runs the page, stopped before its first line. with(url): what is done with it. */
async function paged(then) {
  const dir = mkdtempSync(join(tmpdir(), 'wrkr-asks-')), file = join(dir, 'page.cjs'); writeFileSync(file, CODE);
  const child = spawn(process.execPath, ['--inspect-brk=127.0.0.1:0', file], { stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true });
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
  await cdp.send('Runtime.runIfWaitingForDebugger');
  const meta = await read; while (await run('typeof go') !== 'function') await new Promise((ok) => setTimeout(ok, 20));
  const q = new Questions(() => CODE), add = async (nodes) => { q.add(nodes); await q.put(cdp, meta, { owner: async () => ({ map: null, path: 'page.cjs' }) }); };
  return { cdp, run, close, q, add };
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
    for (const n of [1, 2]) { assert.equal(await run('paint()'), 1); assert.deepEqual((await look()).get(key[drawn])?.slice(0, 3), [true, false, []]); assert.equal(q.refused.has(key[drawn]) && !q.never.has(key[drawn]), true, `time ${n}`); }
    // What was asked is known later without the page running again; what may run code of the project is as it was
    await run('go(0)'); await run('state => 0'); assert.ok(stops >= 2); told = await look(); assert.equal(told.get(key[once])?.[0], true);
    assert.equal(await run('is()'), '[[5,12],0,0,0,2,2]', 'nothing was touched, but by what the page itself draws');
    assert.deepEqual(await run('others()'), [0, 0, true], 'no line of the page has met another Reflect.get');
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
      if (broken) { broken(cdp); await deskOf(cdp).stopped(e).catch(() => {}); } else await p.close();
      stood([there.result.value, !!e.hitBreakpoints?.length]);
    });
    await p.add([at('state.count > 3')]); await p.run('go(0)'); ends = true;
    p.run(rest ? '__wrkrHold.stand()' : 'globalThis.came = go(0)').catch(() => {});
    assert.deepEqual(await over, [true, !rest], 'it stood where it should, and there it was another');
    const { run, close } = broken ? p : await talk(url);
    await new Promise((ok) => setTimeout(ok, 100));   // its timers run meanwhile
    // (Who breaks off while the page stands at a question leaves it to the page: that puts its own back when what it was at is done.)
    assert.deepEqual(await run('others()'), [!broken && !rest ? 2 : 0, 0, true]);
    if (!rest) assert.equal(await run('came'), 5, 'and it did what it does');
    await close();
  }));
}

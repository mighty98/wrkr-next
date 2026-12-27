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

const CODE = `let effect = null; const seen = [], track = (k) => { if (effect) seen.push(k); };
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
  if (open === true) n++;
  if (state.count > 3) n++;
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
setInterval(() => {}, 1e6);
`;

test('a question to the page changes nothing there: what would is not asked, and everything else is', { timeout: 60_000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'wrkr-asks-')), file = join(dir, 'page.cjs'); writeFileSync(file, CODE);
  const child = spawn(process.execPath, ['--inspect-brk=127.0.0.1:0', file], { stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true });
  try {
    const url = await new Promise((ok, no) => { let text = ''; child.stderr.on('data', (b) => { text += b; const m = /ws:\/\/\S+/.exec(text); if (m) ok(m[0]); }); child.once('exit', () => no(new Error(text))); });
    const ws = new WebSocket(url), waits = new Map(), on = new Map(); let id = 0;
    await new Promise((ok, no) => { ws.onopen = ok; ws.onerror = no; });
    const cdp = { on: (n, f) => on.set(n, [...on.get(n) ?? [], f]), send: (method, params = {}) => new Promise((ok, no) => { waits.set(++id, [ok, no]); ws.send(JSON.stringify({ id, method, params })); }) };
    ws.onmessage = ({ data }) => { const m = JSON.parse(data); if (!m.id) { for (const f of on.get(m.method) ?? []) f(m.params); return; } const [ok, no] = waits.get(m.id); waits.delete(m.id); if (m.error) no(new Error(m.error.message)); else ok(m.result); };
    const read = new Promise((ok) => cdp.on('Debugger.scriptParsed', (e) => { if (e.url.endsWith('page.cjs')) ok(e); }));
    let stops = 0;
    cdp.on('Debugger.paused', async (e) => { if (e.hitBreakpoints?.length) { stops++; await deskOf(cdp).answer(e.callFrames[0].callFrameId); } await cdp.send('Debugger.resume'); });
    const run = async (expression) => { const r = await cdp.send('Runtime.evaluate', { expression, returnByValue: true }); assert.equal(r.exceptionDetails, undefined, JSON.stringify(r.exceptionDetails)); return r.result.value; };
    await cdp.send('Runtime.enable'); await cdp.send('Debugger.enable');
    await run(`globalThis.window = globalThis; globalThis.Node = class {}; globalThis.Event = class {}; ${HOLD_SCRIPT({ cuts: [0, 1], words: [], values: [] })}`);
    await cdp.send('Runtime.runIfWaitingForDebugger');
    const meta = await read, lines = CODE.split('\n'), q = new Questions(() => CODE), at = (code, more = {}) => { const line = lines.findIndex((l) => l.includes(`if (${code})`)) + 1, col = lines[line - 1].indexOf(code) + 1; return { path: 'page.cjs', code, line, col, endLine: line, endCol: col + code.length, ...more }; };
    while (await run('typeof go') !== 'function') await new Promise((ok) => setTimeout(ok, 20));
    const calm = ['open === true', 'state.count > 3', 'state.rows.length > 1', 'rows.some((r) => r.n > 3)'], once = 'good(rows[1])', no = ['[...prices].length > 1', 'cart.n > 2', 'next.test(word)', 'rows.every(charge)'], drawn = 'shown.left > 6';
    const nodes = [...calm.map((c) => at(c)), at(once, { runs: true }), ...[...no, drawn].map((c) => at(c))], key = Object.fromEntries(nodes.map((n) => [n.code, keyOf(n)]));
    q.add(nodes); await q.put(cdp, meta, { owner: async () => ({ map: null, path: 'page.cjs' }) });
    const look = async () => { await deskOf(cdp).look(); return new Map((await run('__wrkrHold.look()')).told.map(([k, ...x]) => [k, x])); };
    assert.equal(await run('go(0)'), 5); let told = await look();
    assert.deepEqual(calm.map((c) => told.get(key[c])?.[0]), [true, true, true, true]); assert.equal(told.get(key[once])?.[0], true);
    assert.deepEqual([[...q.refused].sort(), no.map((c) => told.has(key[c]))], [no.map((c) => key[c]).sort(), [false, false, false, false]], 'named as what cannot be known');
    // What writes down who reads it while it draws: as what it came out there is not known, and what it is now is
    for (const n of [1, 2]) { assert.equal(await run('paint()'), 1); assert.deepEqual((await look()).get(key[drawn])?.slice(0, 3), [true, false, []]); assert.equal(q.refused.has(key[drawn]) && !q.never.has(key[drawn]), true, `time ${n}`); }
    // What was asked is known later without the page running again; what may run code of the project is as it was
    await run('go(0)'); await run('state => 0'); assert.ok(stops >= 2); told = await look(); assert.equal(told.get(key[once])?.[0], true);
    assert.equal(await run('is()'), '[[5,12],0,0,0,2,2]', 'nothing was touched, but by what the page itself draws');
    ws.close();
  } finally { child.kill(); await new Promise((ok) => { if (child.exitCode !== null || child.signalCode !== null) ok(); else child.once('exit', ok); }); rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); }
});

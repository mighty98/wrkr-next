// To a line, step by step, on a page that is played: its program is real code, read by the graph as it stands and run as it
// stands; only the page around it is a list of what can be done.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Session } from 'node:inspector/promises';
import { Script } from 'node:vm';
import { openGraph } from '../../engine/graph/index.mjs';
import { openReaches } from '../../engine/graph/reaches/index.mjs';
import { HOLD_SCRIPT } from './held.js';
import { Pursuit, outcome, partsOf, parting } from './line.js';
import { Questions } from './questions.js';
import { alive, keyOf } from './wish.js';

/** The stops and looks of questions.js, in one thread: the page answers while it stands still. (That the browser breaks off what changes something is tried in questions.test.mjs.) */
const stops = (session, g) => session.on('Debugger.paused', () => g.__wrkrHold.got(g.__wrkrHold.read())), looked = (g) => { const h = g.__wrkrHold; h.now(h.again()); return h.look(); };

const HOST = 'http://localhost/a.js';
/**
 * A program and what can be done on its page: draw(s) => [{ id, kind, text, fn, arg }], `fn` the function that hears it; a
 * field without one is only read, as document.getElementById(id).value. blind: the graph says of no line who runs it.
 * behind: a condition that has to come true; now: the line as another version has it, which gives the same everywhere.
 */
async function played(code, state, draw, line, { blind = false, behind = null, now = null, most } = {}) {
  const wired = [...new Set([...draw.toString().matchAll(/fn: '(\w+)'/g)].map((m) => m[1]))].map((f) => `document.getElementById('${f}').addEventListener('click', ${f});`).join('\n');
  const text = `const s = ${JSON.stringify(state)};\n${code}\n${wired}\n`, graph = await openReaches(await openGraph([{ path: 'a.js', text }]));
  const reach = blind ? { at: (...a) => ({ ...graph.at(...a), ways: [] }) } : graph;
  const rows = text.split('\n'), at = rows.findIndex((l) => l.includes(line)) + 1, names = [...text.matchAll(/^export function (\w+)/gm)].map((m) => m[1]), typed = new Map(), tried = new Set(), done = [], near = new Set();
  const g = globalThis, had = ['window', 'document', 'Node', 'Event'].map((k) => [k, Object.getOwnPropertyDescriptor(g, k)]), put = (k, value) => Object.defineProperty(g, k, { value, configurable: true, writable: true });
  // (node has the browser's own debugger, so the questions are asked as they are in a page)
  const session = new Session(), scripts = new Map(), cdp = { send: (m, p) => session.post(m, p), on: (n, f) => session.on(n, (e) => f(e.params)) };
  session.connect(); session.on('Debugger.scriptParsed', ({ params }) => scripts.set(params.url, params));
  try {
    put('window', g); put('Node', class {}); put('Event', class {}); put('document', { getElementById: (id) => ({ addEventListener() {}, get value() { return typed.get(id) ?? ''; } }) });
    await cdp.send('Debugger.enable'); await cdp.send('Profiler.enable'); await cdp.send('Profiler.startPreciseCoverage', { callCount: true, detailed: true });
    stops(session, g);
    (0, eval)(HOLD_SCRIPT({ cuts: [0, 1], words: [], values: [] }));   // eslint-disable-line no-eval
    let runs = 0; g.__ran = () => { runs++; };
    new Script(`{ ${text.replace(/^export /gm, '       ').split('\n').map((l, i) => (i !== at - 1 ? l : behind ? `${l} __ran();` : l.replace(line, `__ran();${line}`))).join('\n')}\nglobalThis.__program = { s, ${names.join(', ')} }; }`, { filename: HOST }).runInThisContext();
    const program = g.__program, { s } = program, place = (fn) => { const from = rows.findIndex((l) => l.startsWith(`export function ${fn}(`)); return { path: 'a.js', from: from + 1, to: from + 1 + rows.slice(from).findIndex((l) => l === '}') }; };
    const q = new Questions(() => text), script = scripts.get(HOST), none = { owner: async () => ({ map: null, path: 'a.js' }) };
    let told = new Map(), stood = told;
    const look = () => { told = new Map(looked(g).told.map(([k, value, live, anew]) => [k, { value, live, anew }])); }, hears = (f) => (f ? [place(f)] : []);
    const page = {
      offers: () => draw(s).map((x) => ({ ...x, names: [x.id], at: hears(x.fn), reads: hears(x.readBy) })),
      typed: () => new Map(draw(s).filter((x) => x.kind === 'type').map((x) => [x.id, typed.get(x.id) ?? ''])),
      asked: () => told, stood: () => stood, near: (p) => draw(s).filter((x) => near.has(x.id) && place(x.fn).from <= p.line && p.line <= place(x.fn).to).map((x) => x.id), ran: () => runs,
      ask: async (nodes) => { q.add(nodes); await q.put(cdp, script, none); look(); },
      other: async () => { const x = page.offers().find((o) => !tried.has(like(o.id))); if (!x) return null; await page.do(x, x.kind === 'type' ? 'Sample' : undefined); return x; },
      do: (x, value) => {
        stood = told; tried.add(like(x.id)); done.push(value === undefined ? x.text : `${x.text}=${value}`); assert.ok(done.length < 200, 'it does not end');
        if (value !== undefined) typed.set(x.id, String(value));
        for (const [id, v] of x.fills ?? []) if (!typed.get(id)) typed.set(id, String(v));
        if (x.fn) { program[x.fn](x.kind === 'key' ? { key: value } : value ?? x.arg); near.add(x.id); }
        if (x.clears) for (const id of x.clears) typed.delete(id);
        look(); return true;
      },
    };
    const p = new Pursuit(reach, Object.assign(page, { most }), { log: process.env.WRKR_DEBUG ? console.log : () => {} }), r = await p.to({ path: 'a.js', line: at });
    if (!behind && !now) return { ...r, done, s, spared: p.spared };
    if (now) {
      // (what nobody can work out: with another value it may be another result)
      const was = alive(graph.changed('a.js', at, text.replace(line, now)).test.was);
      return { ...await p.to({ path: 'a.js', line: at }, [], null, parting(was, [was], (know) => (know(was) ? [[{ value: was, op: '!==', than: know(was).value, any: true }]] : []), () => false)), done, s };
    }
    // (on, until a condition behind the line came out as said)
    const n = graph.behind('a.js', at).find((x) => x.code === behind), counted = async () => { const { result } = await cdp.send('Profiler.takePreciseCoverage'); return q.went(script, result.find((x) => x.scriptId === script.scriptId)?.functions ?? [], []); };
    let met = false; const seen = page.do, so = () => met; page.do = async (...x) => { const r = seen(...x); met ||= (await counted()).some(([, is]) => is); return r; };
    q.watch([n]); await page.ask(partsOf(n.test)); await counted();
    return { ...await p.to({ path: 'a.js', line: at }, [], null, outcome({ ...n, test: alive(n.test) }, true, so)), done, s, dear: [...p.dear.values()] };
  } finally { session.disconnect(); for (const [k, d] of had) if (d) Object.defineProperty(g, k, d); else delete g[k]; for (const k of ['__ran', '__program', '__wrkrHold']) delete g[k]; }
}
const like = (id) => id.replace(/:nth-of-type\(\d+\)/g, '');
const fn = (name, body, arg = '') => `export function ${name}(${arg}) {\n${body.split('\n').map((l) => `  ${l}`).join('\n')}\n}\n`;

test('two fields and a button: both are filled, then it is pressed, and nothing else is done', async () => {
  const r = await played(fn('amount', 's.amount = Number(v);', 'v') + fn('month', 's.month = Number(v);', 'v') + fn('save', 'if (s.amount > 0 && s.month > 0) {\n  s.saved = [s.amount, s.month];\n}'), { amount: 0, month: 0 },
    () => [{ id: 'o', kind: 'click', text: 'Help' }, { id: 'a', kind: 'type', text: 'Amount', fn: 'amount' }, { id: 'm', kind: 'type', text: 'Month', fn: 'month' }, { id: 's', kind: 'click', text: 'Save', fn: 'save' }], 's.saved = ');
  assert.equal(r.ran, true, r.done.join(', ')); if (process.env.WRKR_DEBUG) console.log(r.done.join(' > ')); assert.ok(r.s.saved[0] !== r.s.saved[1], 'two values that can be told apart');
  assert.ok(r.done.length <= 5, r.done.join(', '));
});

test('what a button needs is set by another one, behind a condition of its own', async () => {
  const r = await played(fn('title', 's.title = v;', 'v') + fn('item', 's.item = v;', 'v') + fn('add', "if (s.item === '') return;\ns.items = s.items + 1;\nif (s.title) s.valid = true;") + fn('create', 'if (!s.valid) return;\ns.sent = s.items;'), { title: '', item: '', items: 0, valid: false },
    () => [{ id: 't', kind: 'type', text: 'Title', fn: 'title' }, { id: 'i', kind: 'type', text: 'Item', fn: 'item' }, { id: 'a', kind: 'click', text: 'Add', fn: 'add' }, { id: 'c', kind: 'click', text: 'Create', fn: 'create' }], 's.sent = ');
  assert.equal(r.ran, true, r.done.join(', ')); if (process.env.WRKR_DEBUG) console.log(r.done.join(' > '));
});

test('a word out of a list, put together on a keyboard of buttons', async () => {
  const r = await played(fn('press', 'if (s.word.length < 5) s.word = s.word + k;', 'k') + fn('clear', "s.word = '';") + fn('enter', "if (!['BADGE', 'FACED'].includes(s.word)) return;\ns.guesses = s.guesses + 1;"), { word: '', guesses: 0 },
    () => [...'ABCDEFG'].map((k) => ({ id: k, kind: 'click', text: k, fn: 'press', arg: k })).concat({ id: 'x', kind: 'click', text: 'Clear', fn: 'clear' }, { id: 'e', kind: 'click', text: 'Enter', fn: 'enter' }), 's.guesses = ');
  assert.equal(r.ran, true, r.done.join(', ')); if (process.env.WRKR_DEBUG) console.log(r.done.join(' > '));
});

test('letters on other buttons too: those the same code hears are pressed', async () => {
  const keys = (f) => [...'ABCDEFG'].map((k) => ({ id: f + k, kind: 'click', text: k, fn: f, arg: k }));
  const r = await played(fn('press', 'if (s.word.length < 5) s.word = s.word + k;', 'k') + fn('clear', "s.word = '';") + fn('mark', 's.marks = [...s.marks, k];', 'k') + fn('enter', "if (!['BADGE', 'FACED'].includes(s.word)) return;\ns.guesses = s.guesses + 1;"), { word: '', guesses: 0, marks: [] },
    () => [{ id: 'k', kind: 'click', text: 'A', fn: 'press', arg: 'A' }, { id: 'x', kind: 'click', text: 'Clear', fn: 'clear' }, { id: 'e', kind: 'click', text: 'Enter', fn: 'enter' }, ...keys('mark'), ...keys('press')], 's.guesses = ');
  if (process.env.WRKR_DEBUG) console.log(r.done.join(' > '), r.ran, r.s.marks.join('')); assert.equal(r.ran, true, r.done.join(', ')); assert.ok(r.s.marks.length <= 7, r.done.join(', '));
});

test('five times the same button, when five is what is asked', async () => {
  const r = await played(fn('more', 's.n = s.n + 1;') + fn('pay', 'if (s.n >= 5) {\n  s.paid = true;\n}'), { n: 0 }, () => [{ id: 'h', kind: 'click', text: 'Help' }, { id: 'm', kind: 'click', text: 'More', fn: 'more' }, { id: 'p', kind: 'click', text: 'Pay', fn: 'pay' }], 's.paid = ');
  assert.equal(r.ran, true, r.done.join(', ')); if (process.env.WRKR_DEBUG) console.log(r.done.join(' > ')); assert.ok(r.done.length <= 9, r.done.join(', '));
});

test('what nothing on the page changes is said, and it ends', async () => {
  const r = await played(fn('go', "if (s.licence === 'gold') {\n  s.done = true;\n}"), { licence: 'none' }, () => [{ id: 'g', kind: 'click', text: 'Go', fn: 'go' }, { id: 'h', kind: 'click', text: 'Help' }], 's.done = ');
  assert.equal(r.ran, false); assert.deepEqual(r.stuck.map((n) => [n.code, n.is]), [["s.licence === 'gold'", true]]);
});

test('a word typed on the keyboard, of letters nobody offers one by one', async () => {
  const r = await played(fn('keys', "if (/^[a-z]$/.test(e.key) && s.word.length < 5) s.word = s.word + e.key.toUpperCase();\nif (e.key === 'Backspace') s.word = s.word.slice(0, -1);", 'e') + fn('enter', "if (!['BADGE', 'FACED'].includes(s.word)) return;\ns.guesses = s.guesses + 1;"), { word: '', guesses: 0 },
    () => [{ id: 'h', kind: 'click', text: 'Help' }, { id: 'k', kind: 'key', text: 'key', fn: 'keys', sample: ['a'] }, { id: 'e', kind: 'click', text: 'Enter', fn: 'enter' }], 's.guesses = ');
  assert.equal(r.ran, true, r.done.join(', ')); if (process.env.WRKR_DEBUG) console.log(r.done.join(' > '));
});

const FORM = fn('add', "const n = Number(document.getElementById('amount').value), note = document.getElementById('note').value;\nif (n > 40 && note.includes('#')) {\n  s.costs = [...s.costs, n];\n}");
const COSTS = () => [{ id: 'h', kind: 'click', text: 'Help' }, { id: 'note', kind: 'type', text: 'Note', readBy: 'add' }, { id: 'amount', kind: 'type', text: 'Amount', readBy: 'add' }, { id: 'add', kind: 'click', text: 'Add', fn: 'add' }];
for (const blind of [false, true]) test(`a form that is read only when it is sent${blind ? ', and nobody is seen who sends it' : ''}`, async () => {
  const r = await played(FORM, { costs: [] }, COSTS, 's.costs = ', { blind });
  assert.equal(r.ran, true, r.done.join(', ')); if (process.env.WRKR_DEBUG) console.log(r.done.join(' > ')); assert.equal(r.known, !blind); assert.ok(r.s.costs[0] > 40);
});

test('an entry of a list, of which the page has none yet', async () => {
  const r = await played(fn('add', "s.rows = [...s.rows, { name: document.getElementById('name').value, open: false }];") + fn('open', 's.rows[i].open = true;', 'i') + fn('remove', 'const row = s.rows[i];\nif (!row.open) return;\ns.gone = row.name;', 'i'), { rows: [] },
    (s) => [{ id: 'name', kind: 'type', text: 'Name', readBy: 'add' }, { id: 'add', kind: 'click', text: 'Add', fn: 'add' }, ...s.rows.flatMap((x, i) => [{ id: `o${i}`, kind: 'click', text: 'Open', fn: 'open', arg: i }, { id: `r${i}`, kind: 'click', text: 'Remove', fn: 'remove', arg: i }])], 's.gone = ');
  assert.equal(r.ran, true, r.done.join(', ')); if (process.env.WRKR_DEBUG) console.log(r.done.join(' > ')); assert.ok(r.done.length <= 10, r.done.join(', '));
});

test('three conditions deep, each set by a step that has a condition itself', async () => {
  const r = await played(fn('agree', 's.agreed = !s.agreed;') + fn('plan', 'if (!s.agreed) return;\ns.plan = p;', 'p') + fn('seats', "if (s.plan !== 'team') return;\ns.seats = Number(v);", 'v') + fn('order', "if (s.agreed) {\n  if (s.plan === 'team') {\n    if (s.seats >= 3) {\n      s.ordered = true;\n    }\n  }\n}"), { agreed: false, plan: 'free', seats: 1 },
    () => [{ id: 'p', kind: 'click', text: 'Prices' }, { id: 'one', kind: 'click', text: 'Solo', fn: 'plan', arg: 'solo' }, { id: 'team', kind: 'click', text: 'Team', fn: 'plan', arg: 'team' }, { id: 'a', kind: 'toggle', text: 'I agree', fn: 'agree' }, { id: 'n', kind: 'type', text: 'Seats', fn: 'seats' }, { id: 'o', kind: 'click', text: 'Order', fn: 'order' }], 's.ordered = ');
  assert.equal(r.ran, true, r.done.join(', ')); if (process.env.WRKR_DEBUG) console.log(r.done.join(' > ')); assert.ok(r.done.length <= 12, r.done.join(', '));
});

test('it ran, but both versions say the same there: on to the values where they part', async () => {
  const code = `const s = { n: 2 };\n${fn('count', 's.n = Number(v);', 'v')}${fn('pay', 's.price = s.n < 9 ? 10 : 8;')}document.getElementById('count').addEventListener('input', count);\ndocument.getElementById('pay').addEventListener('click', pay);\n`, s = { n: 2 }, done = [], nodes = new Map(); let just = false, stood = new Map();
  const reach = await openReaches(await openGraph([{ path: 'a.js', text: code }])), line = code.split('\n').findIndex((l) => l.includes('s.price')) + 1, { was, now } = reach.changed('a.js', line, code.replace('n < 9', 'n <= 9')).test, n = was.of[0];
  const value = (n) => new Function('s', `return (${n.code})`)(s), row = (f) => { const from = code.split('\n').findIndex((l) => l.startsWith(`export function ${f}(`)) + 1; return [{ path: 'a.js', from, to: from + 2 }]; };   // eslint-disable-line no-new-func
  const page = {
    offers: () => [{ id: 'n', kind: 'type', text: 'Count', at: row('count') }, { id: 'p', kind: 'press', text: 'Pay', at: row('pay') }], typed: () => new Map([['n', '']]), near: () => [], ran: () => 1, other: () => null,
    ask: (l) => { for (const n of l) nodes.set(keyOf(n), n); }, asked: () => new Map([...nodes].map(([k, n]) => [k, { value: value(n), live: true }])), stood: () => stood,
    do: (x, v) => { stood = page.asked(); done.push(v === undefined ? x.text : `${x.text}=${v}`); just = x.id === 'p'; if (x.id === 'n') s.n = Number(v); return true; },
  };
  const r = await new Pursuit(reach, page).to({ path: 'a.js', line }, [], null, parting(was, [n], () => [[{ value: n, op: '===', than: 9 }]], () => just && value(was) !== value(now)));
  assert.equal(r.ran, true, done.join(', ')); assert.deepEqual(done.slice(-2), ['Count=9', 'Pay']); assert.ok(done.length <= 3, done.join(', '));
});

test('a value that is handed on: what lives is what was handed over, not what the last call was given', async () => {
  const r = await played(fn('press', 'if (s.code.length < 4) s.code = s.code + k;', 'k') + `export function check(code, by) {\n  if (code.length < 4) return 'more';\n  if (!['4711', '9218'].includes(code)) return 'no';\n  by.opened = code;\n  return 'yes';\n}\n` + fn('unlock', "s.said = check(s.code, s);\ns.code = '';"), { code: '', said: '' },
    () => [...'123456789'].map((k) => ({ id: k, kind: 'click', text: k, fn: 'press', arg: k })).concat({ id: 'u', kind: 'click', text: 'Unlock', fn: 'unlock' }), 'by.opened = ');
  assert.equal(r.ran, true, r.done.join(', ')); if (process.env.WRKR_DEBUG) console.log(r.done.join(' > '));
  assert.ok(r.done.length <= 40, r.done.join(', '));
});

test('a row that has to be made with the right value, checked, and only then sent', async () => {
  const r = await played(fn('add', "s.rows = [...s.rows, { name: document.getElementById('name').value, pieces: Number(document.getElementById('pieces').value), checked: false }];") + fn('check', 's.rows[i].checked = true;', 'i') + `export function parcel(p) {\n  if (!p.checked) return 'to be checked first';\n  if (p.pieces > 25) {\n    return 'on pallets';\n  }\n  return 'sent';\n}\n` + fn('send', 'const row = s.rows[i];\nrow.note = parcel(row);', 'i'), { rows: [] },
    (s) => [{ id: 'name', kind: 'type', text: 'Name', readBy: 'add' }, { id: 'pieces', kind: 'type', text: 'Pieces', readBy: 'add' }, { id: 'add', kind: 'click', text: 'Add', fn: 'add' }, ...s.rows.flatMap((x, i) => [{ id: `c${i}`, path: `ul > li:${i} > b:1`, kind: 'click', text: 'Check', fn: 'check', arg: i }, { id: `s${i}`, path: `ul > li:${i} > b:2`, kind: 'click', text: 'Send', fn: 'send', arg: i }])], "return 'on pallets'");
  if (process.env.WRKR_DEBUG) console.log(r.done.join(' > '));
  assert.equal(r.ran, true, r.done.join(', ')); assert.ok(r.done.length <= 20, r.done.join(', '));
});

// (What makes a row a checked one is not to be read in the code here: it is seen on one row, and then done on the row that
// is wanted, not on the one it was seen on. And one row that says the same as before is enough to know that nothing changed.)
test('what was seen to help one row is done on another one, that needs it, however many there are', async () => {
  const r = await played(fn('add', "s.rows = [...s.rows, { name: 'x', pieces: Number(document.getElementById('pieces').value), checked: false }];") + fn('check', "Reflect.set(s.rows[i], ['che', 'cked'].join(''), true);", 'i') + `export function parcel(p) {\n  if (!p.checked) return 'to be checked first';\n  if (p.pieces > 25) {\n    return 'on pallets';\n  }\n  return 'sent';\n}\n` + fn('send', 'const row = s.rows[i];\nrow.note = parcel(row);', 'i'), { rows: [3, 4, 5, 6, 7, 8, 9, 10].map((pieces) => ({ name: `r${pieces}`, pieces, checked: false })) },
    (s) => [...Array.from({ length: 10 }, (_, i) => ({ id: `help${i}`, path: `nav > b:${i}`, kind: 'click', text: `Help ${i}` })), { id: 'pieces', path: 'form > input', kind: 'type', text: 'Pieces', readBy: 'add', sample: ['7'] }, { id: 'add', path: 'form > button', kind: 'click', text: 'Add', fn: 'add', fills: [['pieces', '7']], clears: ['pieces'] }, ...s.rows.flatMap((x, i) => [{ id: `c${i}`, path: `ul > li:${i} > b:1`, kind: 'click', text: 'Check', fn: 'check', arg: i }, { id: `s${i}`, path: `ul > li:${i} > b:2`, kind: 'click', text: 'Send', fn: 'send', arg: i }])], "return 'on pallets'");
  if (process.env.WRKR_DEBUG) console.log(r.done.join(' > '));
  assert.equal(r.ran, true, r.done.join(', ')); assert.ok(r.done.length <= 50, `${r.done.length}: ${r.done.join(', ')}`);
});

// (Fewer than three rounds of making a row, checking it and sending it: before, it went round until the time was over.)
// (A list whose rows all go through the changed line, and a button whose own words are others each time it is pressed.)
const ARTICLES = [`export function likes(n) {\n  return (n === 1 ? '1 like' : n + ' likes');\n}\nfunction list() {\n  s.view = s.all.map((a) => a.title + likes(a.likes));\n}\n` + fn('add', "const a = { id: ++s.last, likes: 0, title: document.getElementById('title').value };\ns.all = [a, ...s.all];\ns.open = a;\nlist();") + fn('open', 's.open = s.all[i];', 'i') + fn('like', 's.open = { ...s.open, likes: s.open.likes + 1 };\ns.all = s.all.map((a) => (a.id === s.open.id ? s.open : a));\nlist();') + fn('del', 's.all = s.all.filter((a) => a.id !== s.open.id);\ns.open = null;\nlist();') + fn('close', 's.open = null;') + 'list();\n', { all: [{ id: 1, title: 'Hello', likes: 2 }], last: 1, open: null, view: [] },
  (s) => [{ id: 'title', path: 'form > input', kind: 'type', text: 'Title', readBy: 'add', sample: ['Sample text 1'] }, { id: 'add', path: 'form > button', kind: 'click', text: 'Add', fn: 'add', fills: [['title', 'Sample text 1']], clears: ['title'] }, ...s.all.map((a, i) => ({ id: `o${i}`, path: `ul > li:${i} > b`, kind: 'click', text: a.title, fn: 'open', arg: i })), ...(s.open ? [{ id: 'like', path: 'div > b:1', kind: 'click', text: `Like (${s.open.likes})`, fn: 'like' }, { id: 'del', path: 'div > b:2', kind: 'click', text: 'Delete', fn: 'del' }, { id: 'close', path: 'div > b:3', kind: 'click', text: 'Close', fn: 'close' }] : [])], "return (n === 1 ? '1 like' : n + ' likes');"];
test('a form makes the row, its buttons set what else is asked: each row is made with all it needs, and nothing is pressed that has no part in it', async () => {
  const value = (id) => `document.getElementById('${id}').value`;
  const r = await played(fn('add', `s.rows = [...s.rows, { name: ${value('name')}, pieces: Number(${value('pieces')}), weight: Number(${value('weight')}), checked: false, paid: false }];`) + fn('check', 's.rows[i].checked = true;', 'i') + fn('pay', 's.rows[i].paid = true;', 'i') + `export function parcel(p) {\n  if (!p.checked) return 'to be checked first';\n  if (p.pieces > 25) {\n    if (p.weight > 90 && p.paid) {\n      return 'on a pallet';\n    }\n  }\n}\n` + fn('send', 'const row = s.rows[i];\nrow.note = parcel(row);', 'i') + fn('help', 's.said = 1;'), { rows: [] },
    (s) => [{ id: 'help', path: 'nav > b', kind: 'click', text: 'Help', fn: 'help' }, ...['name', 'pieces', 'weight'].map((id) => ({ id, path: `form > ${id}`, kind: 'type', text: id, readBy: 'add', sample: ['7'] })), { id: 'add', path: 'form > button', kind: 'click', text: 'Add', fn: 'add', fills: ['name', 'pieces', 'weight'].map((f) => [f, '7']), clears: ['name', 'pieces', 'weight'] }, ...s.rows.flatMap((x, i) => [{ id: `c${i}`, path: `ul > li:${i} > b:1`, kind: 'click', text: `Check ${i}`, fn: 'check', arg: i }, { id: `p${i}`, path: `ul > li:${i} > b:2`, kind: 'click', text: `Pay ${i}`, fn: 'pay', arg: i }, { id: `s${i}`, path: `ul > li:${i} > b:3`, kind: 'click', text: `Send ${i}`, fn: 'send', arg: i }])], "return 'on a pallet'");
  assert.equal(r.ran, true, r.done.join(', ')); assert.equal(r.done.filter((x) => x === 'Add').length, 2, r.done.join(', '));
  assert.deepEqual(r.done.slice(r.done.indexOf('Send 0') + 1), ['Check 0', 'pieces=32', 'weight=97', 'Add', 'Send 1', 'Check 1', 'Pay 1', 'Send 1']);
});
test('a button that says something else each time is the same button', async () => {
  const r = await played(...ARTICLES, { behind: 'n === 1' });
  assert.equal(r.ran, true, r.done.join(', ')); assert.ok(r.done.length <= 15, r.done.join(', '));
});
test('two that never part: it ends when there is nothing new to learn', async () => {
  const r = await played(...ARTICLES, { now: "return n + (n === 1 ? ' like' : ' likes');" });
  if (process.env.WRKR_DEBUG) console.log(r.done.join(' > '));
  assert.equal(r.ran, false); assert.ok(r.done.length <= 40, r.done.join(', '));
});

test('the same with a form that a person sends whole, and that is empty again afterwards', async () => {
  const r = await played(fn('add', "s.rows = [...s.rows, { name: document.getElementById('name').value, pieces: Number(document.getElementById('pieces').value), checked: false }];") + fn('check', 's.rows[i].checked = true;', 'i') + `export function parcel(p) {\n  if (!p.checked) return 'to be checked first';\n  if (p.pieces > 25) {\n    return 'on pallets';\n  }\n  return 'sent';\n}\n` + fn('send', 'const row = s.rows[i];\nrow.note = parcel(row);', 'i'), { rows: [] },
    (s) => [{ id: 'name', kind: 'type', text: 'Name', readBy: 'add', sample: ['Sample item 1'] }, { id: 'pieces', kind: 'type', text: 'Pieces', readBy: 'add', sample: ['7'] }, { id: 'add', kind: 'click', text: 'Add', fn: 'add', fills: [['name', 'Sample item 1'], ['pieces', '7']], clears: ['name', 'pieces'] }, ...s.rows.flatMap((x, i) => [{ id: `c${i}`, path: `ul > li:${i} > b:1`, kind: 'click', text: 'Check', fn: 'check', arg: i }, { id: `s${i}`, path: `ul > li:${i} > b:2`, kind: 'click', text: 'Send', fn: 'send', arg: i }])], "return 'on pallets'");
  if (process.env.WRKR_DEBUG) console.log(r.done.join(' > '));
  assert.equal(r.ran, true, r.done.join(', ')); assert.ok(r.done.length <= 30, r.done.join(', '));
});

const TICKETS = (is) => fn('price', `const rest = n % 5;\nreturn ${is} ? 3 : 4;`, 'n') + fn('sell', 's.sum = s.sum + price(s.sold);\ns.sold = s.sold + 1;');
const DESK = () => [{ id: 's', kind: 'click', text: 'Sell', fn: 'sell' }, { id: 'h', kind: 'click', text: 'Help' }];
test('it ran, and what it calls asks something that has not come true yet: the same again, until it does', async () => {
  const r = await played(TICKETS('rest === 4'), { sold: 0, sum: 0 }, DESK, 's.sum = ', { behind: 'rest === 4' });
  assert.equal(r.ran, true, r.done.join(', ')); assert.deepEqual(r.done, Array(5).fill('Sell'));
});
test('what would take more steps than there is room for is not begun, and it is known what it would take', async () => {
  const r = await played(TICKETS('n >= 10000'), { sold: 0, sum: 0 }, DESK, 's.sum = ', { behind: 'n >= 10000', most: 300 });
  assert.equal(r.ran, false); assert.ok(r.done.length <= 5, r.done.join(', ')); assert.deepEqual(r.dear.map((d) => d.text), ['Sell']); assert.ok(r.dear[0].times > 9990, JSON.stringify(r.dear));
});

test('what decides comes round again and again: the same button until it does, though another one sets it back', async () => {
  const r = await played(`function price(sold) {\n  const rest = sold % 5;\n  const off = rest === 4 ? 1 : 0;\n  return 4 - off;\n}\nfunction ticket(sold) {\n  const n = 1;\n  return { n, price: price(sold) };\n}\nconst draw = () => { s.sold = s.tickets.length; };\n${fn('sell', 's.tickets.push(ticket(s.tickets.length)); draw();')}${fn('begin', 's.tickets = []; draw();')}`, { tickets: [], sold: 0 },
    () => [{ id: 's', kind: 'click', text: 'Sell', fn: 'sell' }, { id: 'n', kind: 'click', text: 'New', fn: 'begin' }], 'return { n, price', { behind: 'rest === 4' });
  assert.equal(r.ran, true, r.done.join(', ')); assert.ok(r.done.length <= 10, r.done.join(', '));
});

// Pages made up at random: buttons and fields that count, set or empty one number, come later, or only show it. The walk
// is told of the number as a page tells it. Going round without doing anything leaves no timer of ours a chance.
const page_ = (seed) => {
  let x = seed * 2654435761 % 4294967296; const rnd = (n) => { x = (x * 1664525 + 1013904223) % 4294967296; return Math.floor(x / 65536) % n; };
  const all = Array.from({ length: 2 + rnd(5) }, (_, i) => { const typed = rnd(5) === 0; return { id: `b${i}`, kind: typed ? 'type' : 'press', text: `B${i}`, path: `body > ${rnd(2) ? `ul > li${rnd(3)} > ` : ''}b${i}`, from: 10 + 3 * i, reads: rnd(3) > 0, does: rnd(6), v: rnd(5), after: rnd(4) === 0 ? 1 + rnd(3) : 0, ...(typed ? { sample: ['7'] } : {}) }; });
  return { rnd, all, sets: rnd(2), live: rnd(3) === 0 };
};
const at_ = (code, line, col, more) => ({ code, path: 'a.js', line, col, endLine: line, endCol: col + code.length, plain: true, from: [], ...more });
/** Goes for one of two values of the number, or for its being more than one of them, until so much was done. */
async function gone({ rnd, all, sets, live }, most) {
  const ways = all.filter((b) => b.reads).map((b) => ({ start: { event: 'click', path: 'a.js', line: b.from }, steps: [{ path: 'a.js', line: b.from, col: 3 }], needs: [] }));
  const read = at_('n', 100, 10, { from: sets ? all.filter((b) => b.does < 4).map((b) => ({ kind: 'constant', value: String(b.v), set: { path: 'a.js', line: b.from + 1, col: 3 } })) : [] }), key = keyOf(read), typed = new Map(), did = new Set(), near = new Set(), met = new Set(), done = [];
  let n = 0, count = 0, idle = 0, told = new Map(live ? [[key, { value: 0, live }]] : []), stood = told;
  const page = {
    offers: () => (assert.ok(idle++ < 1000, `goes round and does nothing after ${done.join(' ')}`), all.filter((b) => count >= b.after).map((b) => ({ ...b, at: [{ path: 'a.js', from: b.from, to: b.from + 2 }], reads: [], names: [] }))),
    near: () => [...near], ran: () => done.length + 1, typed: () => typed, asked: () => told, stood: () => stood, ask() {}, most,
    other: async () => { const s = page.offers().find((o) => !did.has(o.id)); return s && await page.do(s, s.sample?.[0]) ? s : null; },
    do: async (s, v) => {
      if (done.length >= most) return false;
      const b = all.find((y) => y.id === s.id); idle = 0; stood = told; done.push(b.text); did.add(b.id); count++;
      if (b.sample) { typed.set(b.id, String(v)); if (b.does < 4) n = Number(v); } else if (b.does < 4) n = [n + 1, b.v, n + b.v, 0][b.does];
      if (b.reads) { near.add(b.id); met.add(n); told = new Map([[key, { value: n, live, anew: { was: n } }]]); } else if (live) told = new Map([[key, { value: n, live }]]);
      return true;
    },
  };
  const want = [rnd(12), rnd(12)], was = at_('n > 9', 100, 10), number = at_(String(want[0]), 100, 20, { from: [{ kind: 'constant' }] });
  const goal = rnd(2) ? parting(was, [read], () => want.map((than) => [{ value: read, op: '===', than }]), () => want.some((v) => met.has(v))) : outcome({ ...was, test: { ...was, op: '>', of: [read, number] } }, true, () => [...met].some((v) => v > want[0]));
  const reach = { at: (_, line) => ({ inside: [], ways: line === 100 ? ways : all.filter((b) => b.from + 1 === line).map((b) => ({ start: { event: 'click', path: 'a.js', line: b.from }, steps: [], needs: [] })) }) };
  return { ...await new Pursuit(reach, page, {}).to({ path: 'a.js', line: 100 }, [], null, goal), done };
}
const b = (i, more) => ({ id: `b${i}`, kind: 'press', text: `B${i}`, path: `body > b${i}`, from: 10 + 3 * i, reads: true, does: 0, v: 0, after: 0, ...more }), toBe = (v) => (n) => (n === 12 ? v : 1);
test('a button that puts the number back to the same each time is known for it, and the one that counts on is pressed', async () => {
  const r = await gone({ rnd: toBe(9), all: [b(0, { does: 1, v: 3 }), b(1)], sets: 1, live: true }, 100);
  assert.deepEqual([r.ran, r.done.slice(-6)], [true, Array(6).fill('B1')], r.done.join(' '));
});
test('what stands in a field is read by a button elsewhere: that button is pressed when it was typed in', async () => {
  const r = await gone({ rnd: toBe(4), all: [b(0, { does: 4 }), b(1, { kind: 'type', does: 1, reads: false, sample: ['7'] })], sets: 0, live: false }, 100);
  assert.deepEqual([r.ran, r.done.slice(-2)], [true, ['B1', 'B0']], r.done.join(' '));
});
test('a number that only gets farther from what is wanted: it is seen, and it ends', async () => {
  const r = await gone({ rnd: toBe(5), all: [b(0, { does: 2, v: 3 }), b(1, { kind: 'type', does: 4, sample: ['7'] })], sets: 1, live: true }, 1000);
  assert.equal(r.ran, false); assert.ok(r.done.length < 1000, r.done.slice(0, 40).join(' '));
});
test('a button that comes only when the others have said twice the same: it is pressed, and nothing goes round for good', async () => {
  // a page under a notice that has to be pressed away twice, and shows the same number both times
  const r = await gone({ rnd: toBe(3), all: [b(1, { after: 2 }), b(0, { does: 3 })], sets: 0, live: false }, 50);
  assert.deepEqual([r.ran, r.done], [true, ['B0', 'B0', 'B1', 'B1', 'B1']]);
});
test('whatever the page does, every round of the way to a line does something, and it ends before there is no room left', async () => {
  for (let seed = 1; seed <= 1500; seed++) {
    const { done } = await gone(page_(seed), 1000).catch((e) => { throw new Error(`page ${seed}: ${e.message}`); });
    assert.ok(done.length < 1000, `page ${seed} is pressed on without anything new: ${done.slice(-8).join(' ')}`);
  }
});

/** What a page keeps of the values it is asked for (held.js), with a window of nothing. */
const held = () => { const window = {}; new Function('window', 'Node', 'Event', `return ${HOLD_SCRIPT({ cuts: [0], words: [], values: [] })}`)(window, class {}, class {}); return window.__wrkrHold; };
/** A made-up page with a list: a form makes a row, buttons of the row set what it is (`f`: a number typed in, `g`: a yes), and one button of it asks for some of that, one after the other or all at once.
 * drawn: what draws the rows holds these values too, so they are known before the button is pressed, for as long as all rows say the same. The answers are those held.js gives. */
async function listed(seed, drawn = false) {
  let x = seed; const rnd = (n) => { x = (x * 1664525 + 1013904223) % 4294967296; return Math.floor(x / 65536) % n; }, some = (n, k) => Array.from({ length: n }, (_, i) => `${k}${i}`);
  const typed = new Map(some(1 + rnd(3), 'f').map((f) => [f, ''])), sets = some(1 + rnd(3), 'g'), useless = some(rnd(4), 'other'), one = (line, col = 3) => ({ path: 'a.js', line, col }), lineOf = (g) => 40 + 3 * sets.indexOf(g), at = (from) => [{ path: 'a.js', from, to: from + 2 }];
  const asked = [...typed.keys(), ...sets].filter(() => rnd(2)).map((of) => ({ of, than: of[0] === 'f' ? 8 + rnd(30) : null, by: rnd(100) })).sort((a, b) => a.by - b.by), inOrder = rnd(2), from = rnd(2) ? [{ kind: 'data', names: [], set: one(11) }] : [], known = new Map();
  if (!asked.length) return null;
  const needs = asked.map(({ of, than }, i) => {
    const row = at_(`row.${of}`, 101 + i, 10, { from: [...from, ...(than ? [{ kind: 'field', on: { attrs: { id: of } }, set: one(11), through: [one(11)] }] : [['false', 11], ['true', lineOf(of) + 1]].map(([value, line]) => ({ kind: 'constant', value, set: one(line) })))] });
    const test = than ? at_(`row.${of} > ${than}`, 101 + i, 10, { op: '>', ...(drawn ? { made: true } : {}), of: [row, at_(String(than), 101 + i, 30, { from: [{ kind: 'constant' }] })] }) : row;
    known.set(keyOf(row), [i, (r) => r[of]]); if (than && !drawn) known.set(keyOf(test), [i, (r) => r[of] > than]);
    return { is: true, in: one(100), path: 'a.js', line: 100, from: 100, to: 120, test };
  });
  const rows = [], done = [], tried = new Set(), near = new Set(), asks = new Set(); let runs = 0, told = new Map(), stood = told;
  const hold = drawn ? held() : null, all = (row) => Object.fromEntries([...asks].filter((k) => known.has(k)).map((k) => [k, () => known.get(k)[1](row)]));
  const page = {
    offers: () => [{ id: 'add', path: 'form', at: at(10), fills: [...typed].filter(([, v]) => !v).map(([f]) => [f, '7']) }, ...[...typed].map(([f]) => ({ id: f, kind: 'type', path: `form > ${f}`, at: [], reads: at(10), names: [f], sample: ['7'] })), ...useless.map((o, i) => ({ id: o, path: `nav > ${o}`, at: at(60 + 3 * i) })),
      ...rows.flatMap((_, i) => [...sets, 'go'].map((b) => ({ id: `${b} of ${i}`, does: b, row: i, path: `ul > li:nth-of-type(${i + 1}) > ${b}`, at: at(b === 'go' ? 90 : lineOf(b)) })))].map((s) => ({ kind: 'press', text: s.id, reads: [], names: [], ...s })),
    near: ({ line }) => (line === 100 ? [...near] : []), ran: ({ line }) => (line === 130 ? runs : 0), typed: () => typed, asked: () => told, stood: () => stood, ask(l) { for (const n of l) asks.add(keyOf(n)); },
    other: async () => { const s = page.offers().find((o) => !tried.has(o.id)); return s && await page.do(s, s.sample?.[0]) ? s : null; },
    do: async (s, v) => {
      tried.add(s.id); done.push(v === undefined ? s.id : `${s.id}=${v}`); assert.ok(done.length < 200, 'it does not end'); stood = told; told = new Map([...told].map(([k, { value }]) => [k, { value }]));
      if (s.kind === 'type') typed.set(s.id, String(v));
      else if (s.id === 'add') { for (const [f, w] of s.fills) typed.set(f, w); rows.push(Object.fromEntries([...[...typed].map(([f, w]) => [f, Number(w)]), ...sets.map((g) => [g, false])])); for (const f of typed.keys()) typed.set(f, ''); }
      else if (s.does && s.does !== 'go') rows[s.row][s.does] = true;
      else if (s.does) {
        const row = rows[s.row]; if (drawn) hold.ask('go', all(row), []);
        const open = asked.findIndex(({ of, than }) => !(than ? row[of] > than : row[of])); near.add(s.id); if (open < 0) runs++;
        for (const k of asks) if (known.has(k) && !drawn) { const [i, get] = known.get(k), old = told.get(k)?.value; if (!inOrder || open < 0 || i <= open) told.set(k, { value: get(row), anew: { was: get(row), ...(old === undefined ? {} : { old }) } }); }
      }
      if (drawn) { if (s.row !== undefined || s.id === 'add') for (const row of rows) hold.ask('row', all(row), Object.keys(all(row))); told = new Map(hold.look().told.map(([k, value, live, anew]) => [k, { value, live, anew }])); }
      return true;
    },
  };
  const way = (line, steps, needs) => ({ start: { event: 'click', ...one(line) }, steps, needs }), reach = { at: (_, line) => ({ inside: [], ways: line === 130 ? [way(90, [one(90), one(100)], needs)] : [way(line - 1, [one(line - 1)], [])] }) };
  return { ...await new Pursuit(reach, page, {}).to({ path: 'a.js', line: 130 }), done };
}
test('whatever is asked of a row: it is made once to learn what that is and once as it has to be, and nothing is pressed that has no part in it', async () => {
  for (let seed = 1; seed <= 1500; seed++) {
    const r = await listed(seed).catch((e) => { throw new Error(`page ${seed}: ${e.message}`); }), all = `page ${seed}: ${r?.done.join(', ')}`;
    if (r) { assert.ok(r.ran, all); assert.ok(r.done.filter((x) => x === 'add').length <= 2 && !r.done.some((x) => x.startsWith('other')), all); }
  }
});
test('the same where what draws the rows holds the values: known of one row, and of none when the rows are not alike', async () => {
  for (let seed = 1; seed <= 1500; seed++) {
    const r = await listed(seed, true).catch((e) => { throw new Error(`page ${seed}: ${e.message}`); }), all = `page ${seed}: ${r?.done.join(', ')}`;
    if (r) { assert.ok(r.ran, all); assert.ok(r.done.filter((x) => x === 'add').length <= 2 && !r.done.some((x) => x.startsWith('other')), all); }
  }
});

test('what is held and was looked at only in part is said, with how much of it', () => {
  const hold = held(), long = Array.from({ length: 501 }, (_, i) => `n${i}`);
  assert.equal(hold.ask('ask 1', { 'a.js:1:1-1:5': () => long }, []), false, 'a list that lies there is read without a stop'); const look = () => { hold.now(hold.again()); return hold.look(); };
  for (let i = 0; i < 201; i++) hold.hit('b.js|7:3', { few: () => [1, 2], tree: () => long });
  assert.deepEqual(look().cut, ['b.js tree: the first 400 parts of it', 'b.js tree: 20 of its entries were tried in fields', 'b.js:7: the first 200 times it ran after a step', 'a.js:1:1: the first 500 entries of the list']);
  assert.deepEqual(look().cut.filter((x) => !/tree/.test(x)), ['a.js:1:1: the first 500 entries of the list']);   // (the times are counted from one look to the next)
  for (let i = 0; i < 51; i++) if (hold.ask('ask 2', { 'a.js:2:1-2:5': () => i }, [], ['a.js:2:1-2:5'])) hold.got(hold.read());
  assert.ok(look().cut.includes('a condition: the first 50 times something was asked there after a step'));
});

test('fields that all lead to the one place where a value is set: each is typed in once, and then something else is done', async () => {
  const files = [['src/Field.jsx', "export function Field({ value, onChange }) {\n  return <input value={value} onChange={(e) => {\n    onChange(e.target.value);\n  }} />;\n}\n"],
    ['src/App.jsx', "import { useState } from 'react';\nimport { Field } from './Field.jsx';\nconst fields = ['price', 'savings', 'monthly'];\nexport function App() {\n  const [state, setState] = useState(() => ({ price: 5, savings: 6, monthly: 0 }));\n  const [tab, setTab] = useState(0);\n  function change(field, value) {\n    setState((prev) => ({ ...prev, [field]: Number(value) || 1 }));\n  }\n  const over = () => {\n    if (!(state.monthly > 0)) return null;\n    return 'over ' + state.monthly;\n  };\n  return <main>{over()}{fields.slice(0, 2 + tab).map((f) => <Field key={f} value={state[f]} onChange={(v) => change(f, v)} />)}\n    <button onClick={() => {\n      setTab(1);\n    }}>More</button></main>;\n}\n"],
    ['src/main.jsx', "import { createRoot } from 'react-dom/client';\nimport { App } from './App.jsx';\ncreateRoot(document.getElementById('root')).render(<App />);\n"]].map(([path, text]) => ({ path, text }));
  const reach = await openReaches(await openGraph(files)), app = files[1].text.split('\n'), line = app.findIndex((l) => l.includes("return 'over")) + 1, more = app.findIndex((l) => l.includes('setTab(1)')) + 1;
  const state = { price: 5, savings: 6, monthly: 0 }, known = new Map(), nodes = new Map(), done = []; let tab = 0; const had = new Set();
  const look = () => { for (const [k, x] of nodes) try { known.set(k, { value: Function('state', 'tab', `return (${x.code});`)(state, tab), live: false }); } catch { /* not here */ } };
  const page = { offers: () => [...['price', 'savings', 'monthly'].slice(0, 2 + tab).map((f) => ({ id: `fill ${f}`, path: f, kind: 'type', text: f, names: [], now: String(state[f]), sample: ['Sample'], at: [{ path: 'src/Field.jsx', from: 2, to: 4 }], reads: [] })), { id: 'click more', path: 'more', kind: 'press', text: 'More', names: [], at: [{ path: 'src/App.jsx', from: more - 1, to: more + 1 }], reads: [] }],
    typed: () => new Map(Object.entries(state).slice(0, 2 + tab).map(([f, v]) => [`fill ${f}`, String(v)])), asked: () => known, stood: () => known, near: () => ['fill price', 'fill savings'], ran: () => Number(state.monthly > 0),
    ask: async (l) => { for (const x of l) nodes.set(keyOf(x), x); look(); },
    do: async (s, value) => { done.push(s.text); had.add(s.id); assert.ok(done.length < 60, `it does not end: ${done.slice(0, 12).join(', ')}`); if (s.kind === 'type') state[s.path] = Number(value) || 1; else tab = 1; look(); return true; },
    other: async () => { const s = page.offers().find((x) => !had.has(x.id)); if (s) await page.do(s, s.kind === 'type' ? 'Sample' : undefined); return s ?? null; } };
  const r = await new Pursuit(reach, page, {}).to({ path: 'src/App.jsx', line });
  assert.equal(r.ran, true, done.join(', '));
});

test('a page is opened again only where something was kept or asked since: else it opens the same way', async () => {
  const run = async (kept) => {
    const reach = { at: () => ({ inside: [], ways: [{ start: { event: 'load', path: 'a.js', line: 1 }, steps: [], needs: [] }] }) }, done = []; let writes = 0;
    const list = [{ id: 'open', kind: 'open', text: 'open' }, ...['look', 'save', 'help', 'about'].map((t) => ({ id: `click ${t}`, kind: 'press', text: t }))].map((s) => ({ at: [], reads: [], names: [], ...s, path: s.id }));
    const page = { offers: () => list, typed: () => new Map(), asked: () => new Map(), stood: () => new Map(), near: () => [], ran: () => 0, ask: async () => {}, ...(kept ? { kept: () => String(writes) } : {}),
      do: async (s) => { done.push(s.text); if (s.text === 'save') writes++; return true; }, other: async () => { const s = list.find((x) => !done.includes(x.text)); if (s) await page.do(s); return s ?? null; } };
    const p = new Pursuit(reach, page, {}); for (const line of [1, 2]) await p.to({ path: 'a.js', line }); for (;;) { if (!(await p.other())) break; await p.to({ path: 'a.js', line: 1 }); }
    return done.join(' ');
  };
  assert.equal(await run(true), 'open look save open help about'); assert.equal(await run(false), 'open open look open save open help open about open');
});

test('what makes a new row stands behind it then, and is the same one all the same', async () => {
  const r = await played(fn('add', 's.lists = [...s.lists, { cards: [] }];') + fn('remove', 'const found = s.lists.filter((l) => l.cards.length > 5);\nif (found.length) {\n  s.gone = true;\n}') + fn('look', 's.looked = true;'), { lists: [], gone: false },
    (s) => [...s.lists.map((_, i) => ({ id: `div > div:nth-of-type(${i + 1}) > p`, kind: 'click', text: 'Look', fn: 'look' })), { id: `div > div:nth-of-type(${s.lists.length + 1}) > form`, kind: 'click', text: 'Add', fn: 'add' }, { id: 'r', kind: 'click', text: 'Delete', fn: 'remove' }], 's.gone = ');
  assert.equal(r.ran, false); assert.ok(r.done.length < 30, r.done.join(', '));
});

test('where nothing that was there set a value, what has come since is tried at once', async () => {
  const rest = Array.from({ length: 12 }, (_, i) => `rest ${i}`);
  const r = await played(fn('put', 's.sums = JSON.parse(JSON.stringify(s.sums).replace(`"${k}":0`, `"${k}":1`));', 'k') + fn('turn', 's.page = 1;') + fn('rest', 's.last = k;', 'k') + fn('look', 'if (s.sums.month > 0) {\n  s.seen = true;\n}'), { page: 0, last: null, sums: { price: 0, savings: 0, month: 0 } },
    (s) => [...['price', 'savings'].map((k) => ({ id: k, kind: 'click', text: k, fn: 'put', arg: k })), { id: 'turn', kind: 'click', text: 'turn', fn: 'turn' }, ...rest.map((k) => ({ id: k, kind: 'click', text: k, fn: 'rest', arg: k })), ...(s.page ? [{ id: 'month', kind: 'click', text: 'month', fn: 'put', arg: 'month' }] : []), { id: 'look', kind: 'click', text: 'look', fn: 'look' }], 's.seen = ');
  assert.equal(r.ran, true); assert.ok(!r.done.some((x) => x.startsWith('rest')), r.done.join(', '));
});

test('what changed a value before is not done again and again where it gives the same each time', async () => {
  const rest = Array.from({ length: 20 }, (_, i) => `rest ${i}`);
  const r = await played(fn('up', 's.n = 1;') + fn('down', 's.n = 0;') + fn('rest', 's.last = k;', 'k') + fn('look', 'if (s.n > 5) {\n  s.seen = true;\n}'), { n: 0, last: null },
    () => [{ id: 'up', kind: 'click', text: 'up', fn: 'up' }, { id: 'down', kind: 'click', text: 'down', fn: 'down' }, ...rest.map((k) => ({ id: k, kind: 'click', text: k, fn: 'rest', arg: k })), { id: 'look', kind: 'click', text: 'look', fn: 'look' }], 's.seen = ');
  assert.equal(r.ran, false); assert.equal(r.done.filter((x) => x.startsWith('rest')).length, 20, 'everything else was done');
  assert.ok(r.done.length < 40, `${r.done.length}: ${r.done.join(', ')}`); assert.deepEqual([...r.spared].sort(), ['down', 'look', 'up'], 'and what was left out is known by name');
});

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
    await cdp.send('Debugger.enable');
    (0, eval)(HOLD_SCRIPT({ cuts: [0, 1], words: [], values: [] }));   // eslint-disable-line no-eval
    let runs = 0; g.__ran = () => { runs++; };
    new Script(`{ ${text.replace(/^export /gm, '       ').split('\n').map((l, i) => (i !== at - 1 ? l : behind ? `${l} __ran();` : l.replace(line, `__ran();${line}`))).join('\n')}\nglobalThis.__program = { s, ${names.join(', ')} }; }`, { filename: HOST }).runInThisContext();
    const program = g.__program, { s } = program, place = (fn) => { const from = rows.findIndex((l) => l.startsWith(`export function ${fn}(`)); return { path: 'a.js', from: from + 1, to: from + 1 + rows.slice(from).findIndex((l) => l === '}') }; };
    const q = new Questions(() => text), script = scripts.get(HOST), none = { sourcesOf: () => null, mapOf: () => null };
    let told = new Map(), stood = told; const came = new Set();
    const look = () => { told = new Map(g.__wrkrHold.look().told.map(([k, value, live, out, anew]) => { if (out.includes(true)) came.add(k); return [k, { value, live, anew }]; })); }, hears = (f) => (f ? [place(f)] : []);
    const page = {
      offers: () => draw(s).map((x) => ({ ...x, names: [x.id], at: hears(x.fn), reads: hears(x.readBy) })),
      typed: () => new Map(draw(s).filter((x) => x.kind === 'type').map((x) => [x.id, typed.get(x.id) ?? ''])),
      asked: () => told, stood: () => stood, near: (p) => draw(s).filter((x) => near.has(x.id) && place(x.fn).from <= p.line && p.line <= place(x.fn).to).map((x) => x.id), ran: () => runs,
      ask: async (nodes) => { q.add(nodes); await q.put(cdp, script, none); look(); },
      other: () => { const x = page.offers().find((o) => !tried.has(o.id)); if (!x) return null; page.do(x, x.kind === 'type' ? 'Sample' : undefined); return x; },
      do: (x, value) => {
        stood = told; tried.add(x.id); done.push(value === undefined ? x.text : `${x.text}=${value}`); assert.ok(done.length < 200, 'it does not end');
        if (value !== undefined) typed.set(x.id, String(value));
        for (const [id, v] of x.fills ?? []) if (!typed.get(id)) typed.set(id, String(v));
        if (x.fn) { program[x.fn](x.kind === 'key' ? { key: value } : value ?? x.arg); near.add(x.id); }
        if (x.clears) for (const id of x.clears) typed.delete(id);
        look(); return true;
      },
    };
    const p = new Pursuit(reach, Object.assign(page, { most }), { log: process.env.WRKR_DEBUG ? console.log : () => {} }), r = await p.to({ path: 'a.js', line: at });
    if (!behind && !now) return { ...r, done, s };
    if (now) {
      const { was, now: next } = graph.changed('a.js', at, text.replace(line, now)).test, pair = [alive(was), alive(next)], as = page.asked;
      page.asked = () => new Map([...as(), ...(as().has(keyOf(pair[0])) ? [[keyOf(pair[1]), as().get(keyOf(pair[0]))]] : [])]);
      return { ...await p.to({ path: 'a.js', line: at }, [], null, parting(pair, () => false)), done, s };
    }
    // (on, until a condition behind the line came out as said)
    let met = false; const seen = page.do; page.do = (...x) => { const r = seen(...x); met ||= came.has(keyOf(n.test)); return r; };
    const n = graph.behind('a.js', at).find((x) => x.code === behind), so = () => met;
    await page.ask(partsOf(n.test));
    return { ...await p.to({ path: 'a.js', line: at }, [], null, outcome({ ...n, test: alive(n.test) }, true, so)), done, s, dear: [...p.dear.values()] };
  } finally { session.disconnect(); for (const [k, d] of had) if (d) Object.defineProperty(g, k, d); else delete g[k]; for (const k of ['__ran', '__program', '__wrkrHold']) delete g[k]; }
}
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
  assert.equal(r.ran, true, r.done.join(', ')); if (process.env.WRKR_DEBUG) console.log(r.done.join(' > ')); assert.ok(r.done.length <= 8, r.done.join(', '));
});

test('three conditions deep, each set by a step that has a condition itself', async () => {
  const r = await played(fn('agree', 's.agreed = !s.agreed;') + fn('plan', 'if (!s.agreed) return;\ns.plan = p;', 'p') + fn('seats', "if (s.plan !== 'team') return;\ns.seats = Number(v);", 'v') + fn('order', "if (s.agreed) {\n  if (s.plan === 'team') {\n    if (s.seats >= 3) {\n      s.ordered = true;\n    }\n  }\n}"), { agreed: false, plan: 'free', seats: 1 },
    () => [{ id: 'p', kind: 'click', text: 'Prices' }, { id: 'one', kind: 'click', text: 'Solo', fn: 'plan', arg: 'solo' }, { id: 'team', kind: 'click', text: 'Team', fn: 'plan', arg: 'team' }, { id: 'a', kind: 'toggle', text: 'I agree', fn: 'agree' }, { id: 'n', kind: 'type', text: 'Seats', fn: 'seats' }, { id: 'o', kind: 'click', text: 'Order', fn: 'order' }], 's.ordered = ');
  assert.equal(r.ran, true, r.done.join(', ')); if (process.env.WRKR_DEBUG) console.log(r.done.join(' > ')); assert.ok(r.done.length <= 12, r.done.join(', '));
});

test('it ran, but both versions say the same there: on to the values where they part', async () => {
  const code = `const s = { n: 2 };\n${fn('count', 's.n = Number(v);', 'v')}${fn('pay', 's.price = s.n < 9 ? 10 : 8;')}document.getElementById('count').addEventListener('input', count);\ndocument.getElementById('pay').addEventListener('click', pay);\n`, s = { n: 2 }, done = [], nodes = new Map(); let just = false, stood = new Map();
  const reach = await openReaches(await openGraph([{ path: 'a.js', text: code }])), line = code.split('\n').findIndex((l) => l.includes('s.price')) + 1, { was, now } = reach.changed('a.js', line, code.replace('n < 9', 'n <= 9')).test;
  const value = (n) => new Function('s', `return (${n.code})`)(s), row = (f) => { const from = code.split('\n').findIndex((l) => l.startsWith(`export function ${f}(`)) + 1; return [{ path: 'a.js', from, to: from + 2 }]; };   // eslint-disable-line no-new-func
  const page = {
    offers: () => [{ id: 'n', kind: 'type', text: 'Count', at: row('count') }, { id: 'p', kind: 'press', text: 'Pay', at: row('pay') }], typed: () => new Map([['n', '']]), near: () => [], ran: () => 1, other: () => null,
    ask: (l) => { for (const n of l) nodes.set(keyOf(n), n); }, asked: () => new Map([...nodes].map(([k, n]) => [k, { value: value(n), live: true }])), stood: () => stood,
    do: (x, v) => { stood = page.asked(); done.push(v === undefined ? x.text : `${x.text}=${v}`); just = x.id === 'p'; if (x.id === 'n') s.n = Number(v); return true; },
  };
  const r = await new Pursuit(reach, page).to({ path: 'a.js', line }, [], null, parting([was, now], () => just && value(was) !== value(now)));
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

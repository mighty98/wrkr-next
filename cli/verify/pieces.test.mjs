// A condition of the source is found in the script that runs, and asked there while it runs. The browser is not needed for
// that: node has the same debugger.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Session } from 'node:inspector/promises';
import { Script } from 'node:vm';
import { HOLD_SCRIPT } from './held.js';
import { piecesIn } from './pieces.js';
import { Questions } from './questions.js';
import { keyOf } from './wish.js';

/** The stops and looks of questions.js, in one thread: the page answers while it stands still. (That the browser breaks off what changes something is tried in questions.test.mjs.) */
const stops = (session, g) => session.on('Debugger.paused', () => g.__wrkrHold.got(g.__wrkrHold.read())), looked = (g) => { const h = g.__wrkrHold; h.now(h.again()); return h.look(); };

const at = (source, line, code, more = {}) => { const col = source.split('\n')[line - 1].indexOf(code) + 1; assert.ok(col, code); return { path: 'app.js', key: code, line, col, endLine: line, endCol: col + code.length, code, ...more }; };
/** Marks as a source map gives them: each word of the source, and where it stands in what was made of it. */
const marks = (pairs) => pairs.map(([at, line, col]) => ({ at, line, col, mine: true })).sort((a, b) => a.at - b.at);

test('what a build put around a value belongs to it, what the source has around it does not', async () => {
  const source = 'const ok = amount > 0;\nshow(String(amount));\n', made = 'function A() {\nconst e = $.get(amount) > 0;\nshow(String($.get(amount)));\n}\n', p = (t, n = 0) => made.indexOf(t, n);
  const m = marks([[p('e ='), 1, 7], [p('amount'), 1, 12], [p('0;'), 1, 21], [p('show'), 2, 1], [p('String'), 2, 6], [p('amount', p('show')), 2, 13]]);
  const r = await piecesIn(made, source, [at(source, 1, 'amount > 0'), at(source, 1, 'amount'), at(source, 2, 'String(amount)', { key: 'text' })], m);
  assert.deepEqual([...r].map(([k, l]) => [k, l.map((x) => x.code)]), [['amount > 0', ['$.get(amount) > 0']], ['amount', ['$.get(amount)']], ['text', ['String($.get(amount))']]]);
});

test('a build that notes only where lines begin: a piece stands where the line says it does, when the build left the line as it was', async () => {
  const source = 'function price(rest) {\n  return rest === 4 ? 1 : 0;\n}\n', wrapped = `(() => {\n${source}})();\n`, line = (n) => wrapped.split('\n').slice(0, n).join('\n').length + 1;
  const m = marks([1, 2, 3].map((n) => [line(n), n, 1])), piece = at(source, 2, 'rest === 4');
  assert.deepEqual((await piecesIn(wrapped, source, [piece], m)).get('rest === 4')?.map((x) => x.code), ['rest === 4']);
  assert.equal((await piecesIn(wrapped.replace('rest === 4', 'n === 4'), source, [piece], m)).size, 0, 'the line is another one there');
});

test('a test a build has turned round is turned back', async () => {
  const source = 'if (a === b) go();\n', made = 'function A(){a!==b||go()}';
  const r = await piecesIn(made, source, [at(source, 1, 'a === b', { op: '===' })], marks([[13, 1, 5], [17, 1, 11], [20, 1, 14]]));
  assert.deepEqual(r.get('a === b').map((x) => x.code), ['!(a!==b)']);
});

test('the running code is asked: in the function itself, and in the one around it once that has its values', async () => {
  const source = `function page(state) {
  const amount = state.amount;
  const month = state.month;
  function save() {
    const both = amount > 0 && month > 0;
    if (!both) return 'no';
    state.saved = true;
    return 'yes';
  }
  return save;
}
globalThis.wrkrTestPage = page;
`;
  const session = new Session(), scripts = new Map(), cdp = { send: (m, p) => session.post(m, p), on: (n, f) => session.on(n, (e) => f(e.params)) };
  session.connect();
  const g = globalThis, had = ['window', 'Node', 'Event'].map((k) => [k, Object.getOwnPropertyDescriptor(g, k)]);
  try {
    g.window = g; g.Node = class {}; g.Event = class {};
    session.on('Debugger.scriptParsed', ({ params }) => scripts.set(params.url, params));
    await cdp.send('Debugger.enable');
    stops(session, g);
    (0, eval)(HOLD_SCRIPT({ cuts: [0, 1], words: [], values: [] }));   // eslint-disable-line no-eval
    new Script(source, { filename: 'http://localhost/app.js' }).runInThisContext();
    const q = new Questions(() => source), nodes = [at(source, 5, 'amount > 0 && month > 0', { op: 'and' }), at(source, 5, 'amount'), at(source, 6, 'both'), at(source, 2, 'state.amount')], ran = { owner: async () => ({ map: null, path: 'app.js' }) };
    const told = () => new Map(looked(g).told), [both, amount, name, own] = nodes.map(keyOf);
    q.add(nodes);
    await q.put(cdp, scripts.get('http://localhost/app.js'), ran);
    assert.equal(told().size, 0, 'nothing has run');
    let save = g.wrkrTestPage({ amount: 5, month: 0 });
    assert.deepEqual([told().get(both), told().get(amount), told().get(own), told().has(name)], [false, 5, 5, false], 'known before anybody saves');
    assert.equal(save(), 'no'); assert.equal(told().get(name), false);
    save = g.wrkrTestPage({ amount: 5, month: 3 });
    assert.equal(told().get(both), true, 'made anew: the new values');
    assert.equal(save(), 'yes');
  } finally { session.disconnect(); for (const [k, d] of had) if (d) Object.defineProperty(g, k, d); else delete g[k]; delete g.wrkrTestPage; delete g.__wrkrHold; }
});

test('what `+=` adds to is read there and can be asked for; what is only put there is not', async () => {
  const text = 'let seed = 1;\nconst f = () => {\n  seed += 2;\n  seed = 3;\n};\n', at = (line) => ({ key: `${line}`, code: 'seed', line, col: 3, endLine: line, endCol: 7 });
  assert.deepEqual([...await piecesIn(text, text, [at(3), at(4)], null)].map(([k, l]) => [k, l.map((x) => x.code)]), [['3', ['seed']]]);
});

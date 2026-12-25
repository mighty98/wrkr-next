// From a condition and what the page holds to what has to change. The conditions are read by the graph, from code as it is written.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openGraph } from '../../engine/graph/index.mjs';
import { openReaches } from '../../engine/graph/reaches/index.mjs';
import { apart, fitting, keyOf, literal, meets, parts, truth, values, wishes } from './wish.js';

/** The condition of `if (...) return done();` in a page's click, as the graph gives it. */
async function asked(condition) {
  const files = [{ path: 'a.js', text: `export function go(s, list, word) {\n  if (${condition}) {\n    done();\n  }\n}\n` }];
  const r = await openReaches(await openGraph(files)), [n] = r.at('a.js', 3).inside;
  assert.equal(n.is, true);
  return n.test;
}
/** What the page holds, by the code that names it. */
const holding = (held) => (n) => (n.code in held ? { value: held[n.code] } : null);
const said = (l) => l.map((way) => way.map((w) => `${w.value.code} ${w.op}${'than' in w ? ` ${JSON.stringify(w.than)}` : ''}`));

test('two fields that both have to be filled: both, and only the one that is not yet', async () => {
  const t = await asked('s.amount > 0 && s.month > 0');
  assert.deepEqual(said(wishes(t, true, holding({ 's.amount': 0, 's.month': 0 }))), [['s.amount > 0', 's.month > 0']]);
  assert.deepEqual(said(wishes(t, true, holding({ 's.amount': 500, 's.month': 0 }))), [['s.month > 0']]);
  assert.deepEqual(wishes(t, true, holding({ 's.amount': 500, 's.month': 3 })), [[]]);
  // to go past it instead, one that is wrong is enough: here both are already
  assert.deepEqual(wishes(t, false, holding({ 's.amount': 0, 's.month': 0 })), [[]]);
});

test('an early return: what must not be, turned round', async () => {
  assert.deepEqual(said(wishes(await asked("!s.title || s.items.length === 0"), false, holding({ 's.title': '', 's.items.length': 0 }))), [['s.title true', 's.items.length !== 0']]);
  assert.deepEqual(said(wishes(await asked("s.screen === 'create'"), true, holding({ 's.screen': 'view' }))), [['s.screen === "create"']]);
  assert.deepEqual(said(wishes(await asked('5 <= word.length'), true, holding({ 'word.length': 2 }))), [['word.length >= 5']]);
});

test('a list that is asked, and a pattern, say themselves what would do', async () => {
  const [[w]] = wishes(await asked('list.includes(word)'), true, holding({ list: ['APPLE', 'BREAD'], word: 'ABCDE' }));
  assert.deepEqual([w.value.code, w.op, values(w, 'ABCDE'), values(w, 'ABCDE', 1)[0]], ['word', 'in', ['APPLE', 'BREAD'], 'BREAD']);
  assert.deepEqual(wishes(await asked('list.has(word)'), false, holding({ list: new Set(['a']), word: 'b' })), [[]]);
  // the place in a list: whether it is in there, or whether it stands first
  assert.deepEqual(said(wishes(await asked('list.indexOf(word) !== -1'), true, holding({ list: ['a'], word: 'b' }))).at(0), ['word in ["a"]']);
  assert.deepEqual(said(wishes(await asked('list.indexOf(word) < 0'), true, holding({ list: ['a'], word: 'a' }))).at(0), ['word not in ["a"]']);
  assert.deepEqual(said(wishes(await asked('list.indexOf(word)'), true, holding({ list: ['a'], word: 'a' }))), [['list.indexOf(word) true']]);
  const [[p]] = wishes(await asked('/^\\d{4}-\\d{2}$/.test(word)'), true, holding({ word: 'x' }));
  assert.deepEqual([p.op, values(p, 'x')], ['fits', ['7777-77']]);
});

test('what cannot be changed gives no wish, and what is not known is asked for itself', async () => {
  assert.deepEqual(wishes(await asked('false'), true, () => null), []);
  assert.deepEqual(said(wishes(await asked('s.open'), true, () => null)), [['s.open true']]);
  assert.deepEqual(said(wishes(await asked('ready(word)'), true, holding({ 'ready(word)': false }))), [['ready(word) true']]);
});

test('values do what is asked, are of the kind that is there, and the second is another one', () => {
  assert.deepEqual(values({ op: '>', than: 0 }, 0), [7, 1]);
  assert.deepEqual(values({ op: '>', than: 0 }, 0, 1), [11, 1]);
  assert.deepEqual(values({ op: 'true' }, ''), ['7', 'Sample 1']); assert.deepEqual(values({ op: 'true' }, 0), [7]); assert.deepEqual(values({ op: 'true' }, false), [true]);
  assert.deepEqual(values({ op: '!==', than: '' }, ''), ['7', 'Sample 1']); assert.deepEqual(values({ op: '!==', than: 'view' }, 'view'), ['7', 'Sample 1']);
  for (const w of [{ op: '<', than: 5 }, { op: '>=', than: 3 }, { op: '===', than: 'x' }, { op: 'false' }]) for (const v of values(w, 9)) assert.ok(meets(w, v), JSON.stringify([w, v]));
});

test('a text for a pattern: made from it and tried on it, or none', () => {
  for (const rx of [/^\d+$/, /^(0|[1-9]\d*)?(\.\d+)?(?<=\d)$/, /^[A-Z]{3}-\d{2,4}$/, /^[^@\s]+@[^@\s]+\.[a-z]{2,}$/i, /yes|no/, /^#(?:[0-9a-f]{3}){1,2}$/i, /\bword\b/, /^\w+\s\w+$/]) { const t = fitting(rx); assert.ok(t !== null && rx.test(t), `${rx}: ${t}`); }
  assert.equal(fitting(/^(?!)$/), null);
});

test('a literal is its own value; anything that is set is not', async () => {
  const t = await asked("word === 'a' && s.n > 1_000"), [a, b] = t.of;
  assert.deepEqual([literal(a.of[1]), literal(b.of[1]), literal(a.of[0])], [{ value: 'a' }, { value: 1000 }, null]);
  assert.match(keyOf(a.of[0]), /^a\.js:2:\d+-2:\d+$/);
});

test('two versions of one test: the values for which they come out different', async () => {
  const pair = async (was, now) => { const text = (c) => `export function go(s, list, word) {\n  if (${c}) {\n    done();\n  }\n}\n`, x = (await openReaches(await openGraph([{ path: 'a.js', text: text(was) }]))).changed('a.js', 2, text(now)).test; return [x.was, x.now]; };
  // the border itself is the one place where < and <= part
  assert.deepEqual(said(apart(...await pair('s.n < 9', 's.n <= 9'), holding({ 's.n': 0 }))), [['s.n === 9']]);
  assert.deepEqual(apart(...await pair('s.n < 9', 's.n <= 9'), holding({ 's.n': 9 })), [[]]);
  // one more condition: it has to be the one that is wrong, with the other right
  assert.ok(said(apart(...await pair('s.a > 0', 's.a > 0 && s.b > 10'), holding({ 's.a': 0, 's.b': 0 }))).every((w) => w.length === 1 && w[0].startsWith('s.a === ')));
  assert.deepEqual(said(apart(...await pair("word === 'in' && s.n > 5", "word === 'in' && s.n > 50"), holding({ word: 'out', 's.n': 0 })))[0], ['word === "in"', 's.n === 6']);
  // no test: the same result for the one value, so another value
  const [was, now] = await (async () => { const text = (n) => `export function go(s) {\n  s.sum = s.total * ${n};\n}\n`, x = (await openReaches(await openGraph([{ path: 'a.js', text: text(2) }]))).changed('a.js', 2, text(3)).test; return [x.was, x.now]; })();
  assert.deepEqual([was.code, now.code], ['s.total * 2', 's.total * 3']);
  assert.deepEqual(said(apart(was, now, () => ({ value: 0 })))[0], ['s.total * 2 !== 0']);
  assert.deepEqual(apart(was, now, (n) => ({ value: n === was ? 4 : 6 })), [[]]);
  // for whoever has to say it: where they part, for how many values they did not, or nothing when a value is not known
  assert.deepEqual(parts(...await pair('s.n > 9', 's.n >= 9'), holding({ 's.n': 0 })), { at: '`s.n` is 9' });
  assert.deepEqual([parts(...await pair('s.n > 3', '3 < s.n'), holding({ 's.n': 0 })), parts(...await pair('s.n > 3', '3 < s.n'), holding({})), parts(was, now, () => ({ value: 0 }))], [{ none: 5 }, {}, {}]);
  // nothing makes a difference
  assert.deepEqual(apart(...await pair('s.n > 3', '3 < s.n'), holding({ 's.n': 0 })), []);
});

test('a call nobody knows is said by its parts only when they say it', async () => {
  const has = await asked('list.has(word)'), cut = await asked('word.split(list)');
  assert.deepEqual([has.may, has.plain, cut.may, cut.plain], [true, false, true, false]);
  assert.deepEqual([['a', ['a']], ['b', ['a']], ['a', {}]].map(([word, list]) => truth(has, holding({ word, list }))), [true, false, null]);
  assert.equal(truth(cut, holding({ word: 'a,b', list: ',' })), null);
});

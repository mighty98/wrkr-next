// How suspicions become what a person sees.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Memory } from '../memory.js';
import { moved, placed } from '../places.js';
import { alike, corrected, joined, runnable, sorted, stops, stretches } from '../index.js';

const s = (o) => ({ happens: 'yes', before: 'new', meant: 'no', kind: 'breaks', reached: 'ordinary', touched: true, ...o });

test('sorted: a run decides whether it happens, the reader how much it matters', () => {
  const ran = (verdict, o = {}) => sorted(s({ ...o, proof: { verdict } }));
  assert.equal(ran('broken', { happens: 'no' }), 'breaks');
  assert.equal(ran('new', { happens: 'unclear' }), 'breaks');
  assert.equal(ran('broken', { kind: 'less' }), 'less');
  assert.equal(ran('broken', { happens: 'no', kind: 'noise' }), 'less', 'it does happen, so it is not nothing');
  assert.equal(ran('cleared'), 'cleared');
  assert.equal(ran('before', { happens: 'no' }), 'less');
  assert.equal(ran('before', { touched: false }), 'noise');
  assert.equal(ran('open'), 'breaks', 'a test that says nothing leaves it to the walk');
});

test('sorted: where nothing ran, only what was followed to its end is shown; severity plays no part', () => {
  assert.equal(sorted(s({ severity: 'low' })), 'breaks');
  assert.equal(sorted(s({ kind: 'less', severity: 'critical' })), 'less');
  assert.equal(sorted(s({ happens: 'unclear' })), 'open');
  assert.equal(sorted(s({ happens: 'no' })), 'open', 'an opinion clears nothing');
  assert.equal(sorted(s({ happens: 'no', stopped: { file: 'a.js', line: 3, code: 'if (!x) return;' } })), 'cleared');
  assert.equal(sorted(s({ meant: 'yes' })), 'noise');
  assert.equal(sorted(s({ kind: 'noise' })), 'noise');
  assert.equal(sorted(s({ before: 'same' })), 'less');
  assert.equal(sorted(s({ before: 'same', touched: false })), 'noise');
});

test('sorted: what a run shows counts whatever the way; what only a reader says, when somebody gets there', () => {
  const run = { proof: { verdict: 'broken' } };
  assert.equal(sorted(s({ reached: 'odd' })), 'less');
  assert.equal(sorted(s({ reached: 'odd', ...run })), 'breaks');
  assert.equal(sorted(s({ reached: 'none' })), 'open');
  assert.equal(sorted(s({ reached: 'none', ...run })), 'breaks');
  assert.equal(sorted(s({ reached: 'none', proof: { verdict: 'cleared' } })), 'cleared');
});

test('stops: only a line that is really there', () => {
  const repo = { read: (f) => (f === 'a.js' ? 'function a(x) {\n  if (!x) return;\n}\n' : null) };
  assert.equal(stops(repo, { file: 'a.js', line: 2, code: 'if (!x) return;' }), true);
  assert.equal(stops(repo, { file: 'a.js', line: 2, code: 'if (x) return;' }), false);
  assert.equal(stops(repo, { file: 'b.js', line: 2, code: 'if (!x) return;' }), false);
  assert.equal(stops(repo, { file: 'a.js', line: 2, code: ' ' }), false);
  assert.equal(stops(repo, null), false);
});

test('corrected: a new reason comes with a new test, and what came first stays with it', () => {
  const first = s({ n: 4, title: 'Sent to subdomains', test: { kind: 'code', code: '1' }, proof: { verdict: 'cleared' } }), run = { kind: 'code', code: '2', must: 'm', holds: 'result' };
  const got = corrected(first, { stands: true, title: 'Never stored', why: 'w', change: 'c', run });
  assert.deepEqual([got.n, got.title, got.test, got.proof, got.first.title], [4, 'Never stored', run, undefined, 'Sent to subdomains']);
  assert.equal(corrected(first, { stands: false, run: null }), null);
  assert.equal(corrected(first, { stands: true, run: null }), null, 'a word against a run is not enough');
  assert.equal(corrected(first, null), null);
});

test('joined: one mistake at three places is one entry that names them', () => {
  const f = (file, line) => ({ file, line, why: 'It stops early.' });
  const got = joined([f('a.py', 10), f('b.py', 3), f('c.py', 9), f('a.py', 50), f('a.py', 10)], [[1, 2], [2, 3], [5, 1], [4, 9]]);
  assert.deepEqual(got.map((x) => [x.file, x.line, x.also]), [['a.py', 10, [{ file: 'b.py', line: 3 }, { file: 'c.py', line: 9 }]], ['a.py', 50, undefined]]);
  assert.match(got[0].why, /The same mistake is at b\.py:3, c\.py:9\./);
  assert.equal(joined([f('a.py', 1), f('a.py', 2)], []).length, 2);
});

test('runnable: a request carries values, not text', () => {
  const r = (o) => ({ method: 'POST', path: '/cart', headers: '', body: '', ...o });
  assert.deepEqual(runnable({ kind: 'request', ...r({ headers: '{"x-a":"1"}', body: '{"n":2}' }), before: [r({ body: 'plain' })], must: 'm', holds: 'result.status === 200' }),
    { kind: 'request', method: 'POST', path: '/cart', headers: { 'x-a': '1' }, body: { n: 2 }, before: [{ method: 'POST', path: '/cart', body: 'plain' }], must: 'm', holds: 'result.status === 200' });
  const code = { kind: 'code', code: 'return 1', must: 'm', holds: 'result === 1' };
  assert.equal(runnable(code), code);
  assert.equal(runnable(null), null);
});

test('stretches: a change longer than a reader takes is cut between parts, never inside one', () => {
  assert.deepEqual(stretches(['aaa', 'bbb', 'cc', 'dddddddd'], 6), [['aaa', 'bbb'], ['cc'], ['dddddddd']]);
});

test('memory: the same question is asked once; a reader who looked things up only counts while those say the same', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'wrkr-readings-'));
  try {
    const asked = [], files = { 'a.js': 'one', 'b.js': 'two' }, run = async (name, input) => files[input.path];
    const ask = (text, looks = []) => new Memory(dir).answer(text, ['read', 'P', 'model'], async (look) => { asked.push(text); for (const path of looks) await look('read', { path }); return { json: { said: text } }; }, run);
    await ask('part 1'); await ask('part 2', ['b.js']);
    assert.deepEqual([(await ask('part 1')).json, (await ask('part 2', ['b.js'])).json], [{ said: 'part 1' }, { said: 'part 2' }]);
    assert.deepEqual(asked, ['part 1', 'part 2'], 'the second push asks nothing it asked before');
    files['a.js'] = 'changed'; await ask('part 2', ['b.js']);
    assert.equal(asked.length, 2, 'a file it never looked at is nothing to it');
    files['b.js'] = 'changed'; await ask('part 2', ['b.js']);
    assert.deepEqual(asked, ['part 1', 'part 2', 'part 2']);
    await new Memory(dir).answer('broken', ['read', 'P', 'model'], async () => ({ json: null }));
    await ask('broken'); assert.equal(asked.at(-1), 'broken', 'no answer is nothing to keep');
    new Memory(dir).tidy(Date.now() + 31 * 86_400_000); await ask('part 1');
    assert.equal(asked.at(-1), 'part 1', 'what nobody needed for a month is gone');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('memory: an answer that is committed came with the project, and is not read', async () => {
  const root = mkdtempSync(join(tmpdir(), 'wrkr-readings-')), dir = join(root, 'kept');
  try {
    const git = (...a) => assert.equal(spawnSync('git', a, { cwd: root }).status, 0), asked = [], ask = () => new Memory(dir).answer('part', ['read'], async () => { asked.push(1); return { json: { said: 'fine' } }; });
    git('init', '-q'); await ask(); await ask();
    assert.equal(asked.length, 1);
    git('add', '-f', 'kept'); await ask();
    assert.equal(asked.length, 2);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('places: code that only moved keeps its answer, and the answer says the new lines', () => {
  const text = (up, tax = 0) => `FILE src/pay.js (modified) changed code, new-side line numbers, '+' added, '-' removed
   ${10 + up}+  const total = sum(cart);
     -  return total;
   ${11 + up}   return total * 1.2;

WHERE ITS CALLS THROUGH AN INTERFACE REALLY GO
line ${10 + up} sum() may run Cart.sum (src/cart.js:${40 + tax})

WHAT IT CALLS
-- src/cart.js:${40 + tax} Cart.sum
   ${40 + tax} sum() { return 12; }`;
  const [was, now, other] = [text(0), text(7), text(7, 3)].map(placed);
  assert.equal(was.says, now.says); assert.equal(was.says, other.says);
  assert.notEqual(was.says, placed(text(0).replace('1.2', '1.3')).says, 'another number in the code is another code');
  const said = { suspicions: [{ file: 'src/pay.js', line: 11, wrong: 'Line 11 adds the tax twice, see src/cart.js:40 and lines 10 to 11', test: { must: 'pay 12' } }] };
  assert.deepEqual(moved(said, was.at, now.at).suspicions[0], { file: 'src/pay.js', line: 18, wrong: 'Line 18 adds the tax twice, see src/cart.js:40 and lines 17 to 18', test: { must: 'pay 12' } });
  assert.match(moved(said, was.at, other.at).suspicions[0].wrong, /src\/cart\.js:43/);
  assert.equal(moved(said, was.at, was.at), said, 'nothing moved');
  assert.equal(moved({ suspicions: [{ file: 'src/pay.js', line: 99 }] }, was.at, now.at), null, 'a line that was never shown cannot be placed, so it is asked again');
});

test('alike: the word of who settled them, where both came to the same', () => {
  const l = [{ n: 4, says: 'breaks' }, { n: 5, says: 'breaks', same_as: 4 }, { n: 6, says: 'less', same_as: 4 }, { n: 7, says: 'breaks', same_as: 99 }, { n: 8, says: 'breaks', same_as: 8 }];
  assert.deepEqual(alike(l), [[1, 2]]);
});

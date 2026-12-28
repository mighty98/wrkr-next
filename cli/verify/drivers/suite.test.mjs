// The project's own tests on both versions: the same call, another answer. Everything that is not compared is said.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { changes } from '../git.js';
import { toolsOf } from './guests.js';
import { verifyCalls } from './run-calls.js';
import { pairs } from './suite.js';

const python = toolsOf('python', process.cwd()), skip = !python ? 'Python is not here' : spawnSync(python, ['-c', 'import pytest, sys; sys.monitoring']).status !== 0 ? 'pytest or Python 3.12 is not here' : false;
const said = new Map();
/** What is said of a project whose files go from `before` to `after`, and where each changed function ended. */
async function check(before, after, options = {}) {
  const root = mkdtempSync(join(tmpdir(), 'wrkr-suite-test-')), git = (...a) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'core.autocrlf=false', ...a], { cwd: root, encoding: 'utf8' });
  const put = (files) => { for (const [name, text] of Object.entries(files)) { mkdirSync(dirname(join(root, name)), { recursive: true }); writeFileSync(join(root, name), text); } };
  try {
    git('init', '-q', '-b', 'main'); put(before); git('add', '-A'); git('commit', '-qm', 'before');
    git('switch', '-qc', 'change'); put(after); git('add', '-A'); git('commit', '-qm', 'after');
    const r = await verifyCalls({ root, change: changes(root, 'main'), ...options }), of = Object.fromEntries(r.ends.all.map((x) => [x.name, x]));
    if (process.env.WRKR_DEBUG) console.error(r.notes.join('\n'), r.findings.map((f) => f.message));
    assert.equal(git('status', '--short'), '', 'nothing is left in the project');
    assert.equal(git('worktree', 'list').trim().split('\n').length, 1, 'no copy of it is left');
    return { ...r, of, notes: r.notes.join('\n'), told: (name) => r.findings.filter((f) => f.message.startsWith(`Called ${name}(`)) };
  } finally { rmSync(root, { recursive: true, force: true }); }
}

test('the calls of a test: what was given the same goes together, whatever came in between', () => {
  const at = (nth, x, name = 'f') => ({ of: ['a.py', name], nth, named: { x } });
  const base = [at(1, 1), at(2, 2), at(3, 2), at(1, 9, 'g')], head = [at(1, 2), at(2, 1), at(3, 3), at(4, 4)];
  assert.deepEqual(pairs(base, head).map((p) => p.map((r) => r?.nth ?? null)), [[1, 2], [2, 1], [3, 3], [1, null], [null, 4]]);
});

// One project for all of it, as each check starts Python many times.
const SHOP = `import random
import threading
import time

RATE = 2
UNREAD = 5


class Till:
    def __init__(self, n):
        self.n = n

    def __str__(self):
        return 'till %d' % self.n

    def fee(self, x):
        self.n += x
        return self.n * RATE


def _alone(x):
    return x + 1


def often(x):
    return x * 2


def takes(lock):
    return bool(lock)


def draws(x):
    return x + random.random()


def noon(x):
    return x + time.time()


def served(port):
    return 'a'


def fails(x):
    return x


def by(k):
    def step(x):
        return x * k
    return step


async def later(x):
    return x


def each(n):
    for i in range(n):
        yield i


def meant(x):
    return x
`;
const TESTS = `import asyncio
import socket
import subprocess
import threading

import pytest

import shop


@pytest.fixture
def till():
    return shop.Till(3)


def test_fee(till):
    assert till.fee(4) == 14


def test_str(till):
    assert str(till) == 'till 3'


@pytest.mark.parametrize('n', [1, 2])
def test_alone(n):
    assert shop._alone(n)


def test_often():
    for i in range(1000):
        shop.often(i)


def test_lock():
    assert shop.takes(threading.Lock())


def test_chance():
    shop.draws(1)
    shop.noon(1)


def test_threads():
    all = [threading.Thread(target=shop.often, args=(i,)) for i in range(4)]
    for t in all:
        t.start()
    for t in all:
        t.join()


def test_server():
    s = socket.create_server(('127.0.0.1', 0))
    there = threading.Thread(target=lambda: s.accept()[0].sendall(shop.served(1).encode()))
    there.start()
    with socket.create_connection(s.getsockname()) as c:
        assert c.recv(10) == b'a'
    there.join()


def test_fails():
    assert shop.fails(0) == 0


def test_by():
    assert shop.by(2)(3) == 6


def test_later():
    assert asyncio.run(shop.later(1)) == 1


def test_each():
    assert list(shop.each(2)) == [0, 1]


def test_outside():
    open('here.txt', 'w').close()
    for name in ('.git', '../wrkr-suite-outside.txt'):
        with pytest.raises(PermissionError):
            open(name, 'w')
    shop.often('held')


def test_program():
    subprocess.run(['git'])
    shop.often(1)
`;
test('the project\'s own tests are run on both versions, and what they give the change is compared', { skip }, async () => {
  const after = [['RATE = 2', 'RATE = 3'], ['UNREAD = 5', 'UNREAD = 6'], ["'till %d'", "'Till %d'"], ['return x + 1', 'return x + 2'], ['return x * 2', 'return 2 * x'], ['bool(lock)', 'lock is not None'], ['x + random.random()', 'random.random() + x'], ['x + time.time()', 'time.time() + x'],
    ["return 'a'", "return 'b'"], ['def fails(x):\n    return x', 'def fails(x):\n    return 1 // x'], ['x * k', 'x * k + 1'], ['async def later(x):\n    return x', 'async def later(x):\n    return x + 1'], ['yield i', 'yield i + 1'], ['def meant(x):\n    return x', 'def meant(x):\n    return 1 // x']].reduce((s, [a, b]) => { assert.ok(s.includes(a), a); return s.replace(a, b); }, SHOP);
  const meant = 'import shop\n\n\ndef test_meant():\n    assert shop.meant(0) == 0\n';
  const r = await check({ 'src/shop.py': SHOP, 'pytest.ini': '[pytest]\npythonpath = src\n', 'tests/test_shop.py': TESTS, 'tests/test_meant.py': meant, 'tests/test_broken.py': 'import not_there\n' }, { 'src/shop.py': after, 'tests/test_meant.py': 'import pytest\nimport shop\n\n\ndef test_meant():\n    with pytest.raises(ZeroDivisionError):\n        shop.meant(0)\n' });
  // What differs, with both answers and the test it is from. (Also of a function no export leads to, of one written in another, of one that waits, of one that gives one after the other, and in a thread.)
  assert.match(r.told('_alone')[0].message, /^Called _alone\(x=1\), as tests\/test_shop\.py::test_alone\[1\] calls it: the answer changed, it had 2 before and has 3 now\. 1 more call/);
  assert.match(r.told('Till.__str__')[0].message, /it had "till 3" before and has "Till 3" now/);
  assert.match(r.told('by.step')[0].message, /it had 6 before and has 7 now/);
  assert.match(r.told('later')[0].message, /it had 1 before and has 2 now/);
  assert.match(r.told('each')[0].message, /it had 0 before and has 1 now/);
  assert.match(r.told('served')[0].message, /as tests\/test_shop\.py::test_server calls it.*it had "a" before and has "b" now/);
  // (A value outside every function counts where a call that was compared read it.)
  assert.match(r.told('Till.fee')[0].message, /as tests\/test_shop\.py::test_fee calls it: the answer changed, it had 14 before and has 21 now/);
  assert.match(r.notes, /it stands outside every function, and no call whose answers were compared read what it says \(src\/shop\.py:6\)/);
  // It fails where it did not. (A test the change itself changes ran as it was, and does not make it broken.)
  assert.equal(r.told('fails')[0].severity, 'high');
  assert.equal(r.told('meant')[0].severity, 'medium');
  assert.match(r.notes, /1 test that comes to the change stands in a file that the change also touches, and ran as before it \(tests\/test_meant\.py\)/);
  // The same: a thousand calls, and chance and the clock, which are the same for both.
  for (const name of ['often', 'draws', 'noon']) assert.equal(r.of[name].end, 'same', name);
  // They write in the copy, and nowhere else: this one came to its last line, and the file it asked for beside the copy is not there.
  assert.match(r.of.often.but.join(), /of 1005 calls handed/);
  assert.ok(!existsSync(join(tmpdir(), 'wrkr-suite-outside.txt')));
  // What cannot be written down is said.
  assert.match(r.of.takes.but.join(), /holds what cannot be read \(lock\)/);
  assert.match(r.notes, /1 file of tests could not be loaded here \(tests\/test_broken\.py: .*not_there/);
});

test('a test that hangs leaves time for the others, and what was not run is counted', { skip }, async () => {
  const r = await check({ 'a.py': 'def f(x):\n    return x\n', 'test_a.py': 'import a\n\n\ndef test_first():\n    assert a.f(1) == 1\n    while True:\n        pass\n\n\ndef test_second():\n    assert a.f(2) == 2\n' }, { 'a.py': 'def f(x):\n    return x + 1\n' }, { maxMinutes: 2 });
  assert.match(r.told('f')[0].message, /as test_a\.py::test_second calls it: the answer changed/);
  assert.match(r.notes, /1 test of the project took over half of the time there was, and was stopped \(test_a\.py::test_first\)/);
});

test('the tests are started as the checks of the project start them, and without that where it does not start', { skip }, async () => {
  const flow = (given) => ({ '.github/workflows/ci.yml': `on: push\njobs:\n  test:\n    runs-on: ubuntu-latest\n    steps:\n      - run: python -m pytest ${given}\n` });
  const tests = { 'a.py': 'def f(x):\n    return x\n', 'test_a.py': 'import a\n\n\ndef test_one():\n    assert a.f(1)\n\n\ndef test_two():\n    assert a.f(2)\n' }, now = { 'a.py': 'def f(x):\n    return x + 1\n' };
  const two = await check({ ...tests, ...flow('-k two') }, now, {});
  assert.match(two.told('f')[0].message, /as test_a\.py::test_two calls it/);
  const none = await check({ ...tests, ...flow('--not-an-option') }, now, {});
  assert.match(none.told('f')[0].message, /as test_a\.py::test_one calls it/);
});

test('where the tests cannot be run, that is said, and the rest goes on', { skip }, async () => {
  const r = await check({ 'a.py': 'def f(x):\n    return x\n\n\nf(1)\n' }, { 'a.py': 'def f(x):\n    return x + 1\n\n\nf(1)\n' });
  assert.match(r.notes, /the project's own tests were not run: pytest finds none/);
  assert.equal(r.told('f').length, 1);
});

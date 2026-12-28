// The ways back from a change, and the keys a piece of code asks about, read from the code.
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { Aim, keysIn } from './aim.js';

test('aim: keys are those the code names, by name, by code or by number', () => {
  assert.deepEqual(keysIn("if (e.key === 'ArrowLeft') back(); else if (e.key === 'k') find(); else say('hello')"), ['ArrowLeft', 'k']);
  assert.deepEqual(keysIn('var map = { 38: 0, 39: 1 }; var m = map[event.which];'), ['ArrowUp', 'ArrowRight']);
  assert.deepEqual(keysIn('const wait = 38;'), [], 'a number is a key only where key codes are asked for');
  assert.deepEqual(keysIn("if ((e.metaKey || e.ctrlKey) && e.code === 'KeyS') save()"), ['s', 'Control+s']);
  assert.deepEqual(keysIn("({ Enter: go, Escape: stop })[e.key]?.()"), ['Enter', 'Escape']);
});

test('aim: what leads back from a line, in the version it is asked for, and what is written in the project', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'aim-'));
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }));
  const git = (...a) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', '-c', 'core.autocrlf=false', '-c', 'commit.gpgsign=false', ...a], { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  const put = (files) => { for (const [p, text] of Object.entries(files)) { mkdirSync(dirname(join(root, p)), { recursive: true }); writeFileSync(join(root, p), text); } git('add', '-A'); git('commit', '-qm', 'next'); return git('rev-parse', 'HEAD'); };
  git('init', '-q');
  const first = put({
    '.gitignore': '.wrkr\n',
    'loan.js': 'export function rate(sum) {\n  return sum > 100 ? 4 : 5;\n}\n',
    'page.js': "import { rate } from './loan.js';\nexport function show(e) {\n  if (e.key === 'Enter') document.title = rate(200);\n}\n",
    'start.js': "import { show } from './page.js';\ndocument.querySelector('input').addEventListener('keydown', show);\n",
    'other.js': "export const greet = () => alert('Good morning');\n",
    'index.html': '<h1>Your loan</h1>\n<script type="module" src="/start.js"></script>\n',
  });
  put({ 'page.js': 'export const nothing = 1;\n' });
  const aim = await Aim.at(root, first, new Map([['loan.js', new Set([2])]]), { now: 'return sum > 50 ? 4 : 5;' });
  assert.deepEqual([aim.far('loan.js', 2, 2), aim.far('page.js', 3, 3), aim.far('start.js', 2, 2), aim.far('other.js', 1, 1)], [0, 1, 2, null]);
  assert.deepEqual([aim.written('Your loan'), aim.written('Good morning'), aim.written('Good evening')], [true, true, false]);
  assert.deepEqual(aim.cuts, [0, 1, 4, 5, 50, 100]);
  // two addresses are one place where only data is another in them: a number of the same kind, a word nobody wrote
  const one = (a, b) => aim.placeOf(a) === aim.placeOf(b);
  assert.deepEqual([one('/loan/120', '/loan/7000'), one('/loan/40', '/loan/70'), one('/loan/ann', '/loan/bob'), one('/loan', '/page'), one('/loan?sum=200', '/loan?sum=300'), one('/loan?sum=200', '/loan#sum=200'), one('/loan?v=0c3fa1-9a0e', '/loan?v=77b-41d22c')], [true, false, true, false, true, false, true]);
  assert.deepEqual(aim.keys({ place: { path: 'page.js', from: 2, to: 4 } }), ['Enter']);
});

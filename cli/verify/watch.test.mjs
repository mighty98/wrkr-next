// A verify comes to an end, whatever goes wrong in it (watch.js).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { changed, skip } from './small.mjs';
import { Watch, apart, before, busy, inside, leaving, reaching, sign, tell } from './watch.js';

const pause = (ms) => new Promise((ok) => setTimeout(ok, ms)), never = () => new Promise(() => {});
const round = async () => { for (;;) await null; }, still = () => { for (;;); };
const brief = () => new Watch({ minutes: 0.01, every: 50 });   // 600 ms
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };

// This file is also the program that is looked on: what it does is its name.
const PROGRAMS = {
  // reaches something, starts a program, and goes round
  async goes(how) {
    const cut = before(); if (cut) return cut;
    const p = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore', windowsHide: true });
    if (how !== 'round' && how !== 'still') { leaving(async () => { await pause(200); mkdirSync(join(how, `wrkr-verify-${alive(p.pid)}`)); }); setTimeout(() => process.disconnect(), 500); return never(); }
    let n = 0; reaching(() => ({ n, started: p.pid })); tell({ check: 'verify' });
    return new Watch({ minutes: 0.05 }).over(async () => { n = 7; await pause(1500); return how === 'round' ? round() : still(); });
  },
  // stands still for longer than it may be silent, because it runs a program and says so
  stands: () => new Watch({ minutes: 0.05 }).over(async () => { tell({ seen: 'one' }); const r = busy(() => spawnSync(process.execPath, ['-e', 'setTimeout(() => {}, 5000)'], { windowsHide: true }).status); await pause(1200); return r; }),
  // a whole verify; it goes round where it would open the browser, or in the middle of the way
  async verify(where) {
    // (A slow machine takes as long as it takes to get there. Only from then on is it a matter of seconds.)
    const round_ = (go) => { tell({ minutes: 0.05 }); return go(); }, step = (l) => { tell({ run: l }); if (where === 'walk' && /^ {4}2 click/.test(l)) round_(still); };
    tell({ check: 'verify' });
    return changed('tutorial', 'score.js', 'n > 9 ? 9 : n', 'Math.min(n, 9)', { log: step, ...(where === 'launch' ? { launch: async () => { await pause(1500); return round_(round); } } : {}) });
  },
};
const ME = fileURLToPath(import.meta.url), [, , what, how] = process.argv;
if (await inside()) { const cut = before(), r = await PROGRAMS[what](how); await tell({ result: { r, first: cut?.runs ?? null } }); process.exit(0); }

test('a promise nobody keeps is not waited for any longer; what goes on is left alone', async () => {
  assert.match((await brief().over(never)).ended, /waited for something that never came/);
  assert.deepEqual(await brief().over(async () => { for (let i = 0; i < 20; i++) { await pause(100); sign(); } return 'done'; }), { value: 'done' });
  const w = brief();
  assert.deepEqual(await w.over(() => w.wait(pause(1500).then(() => 'came'))), { value: 'came' });
  await assert.rejects(brief().over(async () => { throw new Error('as it was'); }), /as it was/);
});

test('of one within another the inner one is ended, and the outer one goes on with what it came to', async () => {
  const w = brief(), so = [];
  assert.deepEqual(await w.over(async () => { const r = await w.over(async () => { so.push(1); await pause(20); so.push(2); return never(); }); return [Object.keys(r)[0], so]; }), { value: ['ended', [1, 2]] });
});

for (const how of ['round', 'still']) test(`who goes round for good (${how}) is ended from outside, with all it started, and what it had reached goes to the next`, async () => {
  const { code, result: { r } } = await apart(ME, ['goes', how]);
  assert.deepEqual([code, r.n, r.check], [0, 7, 'verify']); assert.match(r.why, /went round/);
  for (let i = 0; alive(r.started) && i < 50; i++) await pause(100);
  assert.equal(alive(r.started), false);
});

test('who runs a program and stands still meanwhile is left alone', async () => {
  const heard = [];   // (and what it has seen is heard while it goes on)
  assert.deepEqual((await apart(ME, ['stands'], { hear: (x) => heard.push(x) })).result.r, { value: 0 }); assert.deepEqual(heard, ['one']);
});

/** Does something with a folder of its own for all that is put beside a project, and says what of a verify is left in it. */
async function left(use) {
  const top = mkdtempSync(join(tmpdir(), 'wrkr-watch-')), env = { ...process.env, TEMP: top, TMP: top, TMPDIR: top };
  try { await use(env, top); return readdirSync(top).filter((n) => n.startsWith('wrkr-verify-')); }
  finally { rmSync(top, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); }
}

test('nothing is left of a verify that has no app to run', async () => {
  let text = '';
  assert.deepEqual(await left(async (env, top) => {
    const dir = join(top, 'project'), git = (...a) => assert.equal(spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...a], { cwd: dir, windowsHide: true }).status, 0, a.join(' ')), say = (op) => { writeFileSync(join(dir, 'add.js'), `export const add = (a, b) => a ${op} b;\n`); git('add', '-A'); git('commit', '-qm', op); };
    mkdirSync(dir); writeFileSync(join(dir, 'package.json'), '{"name":"add","type":"module"}\n'); git('init', '-qb', 'main'); say('+'); git('checkout', '-qb', 'work'); say('-');
    const p = spawn(process.execPath, [fileURLToPath(new URL('../wrkr.js', import.meta.url)), 'verify', '--ai', 'none', '--base', 'main'], { cwd: dir, env, windowsHide: true, stdio: ['ignore', 'pipe', 'inherit'] });
    p.stdout.on('data', (b) => { text += b; }); await new Promise((ok) => p.on('exit', ok));
  }), []);
  assert.match(text, /add\(\) \(add\.js:1/);
});

test('told to go in the middle of something: what it started goes first, then what it has to do before it goes is done', async () => {
  const [folder] = await left(async (env, top) => { const { code } = await apart(ME, ['goes', top], { env }); assert.equal(code, 2); });
  assert.match(folder, /^wrkr-verify-false$/);
});

/** A verify that goes round, looked on: its result, and that nothing of it is left: no app, no browser, no folder. */
async function whole(where) {
  let r = null, first = null;
  assert.deepEqual(await left(async (env) => { const { code, result } = await apart(ME, ['verify', where], { env, stdio: ['ignore', 'ignore', 'inherit'] }); assert.ok(result, `it gave no result (exit ${code}): what it died of stands above`); ({ r, first } = result); }), []);
  assert.ok(first, 'it was ended once');
  const apps = [...new Set(first.join('\n').match(/http:\/\/localhost:\d+/g))]; assert.equal(apps.length, 2, first.join('\n'));
  for (const url of apps) await assert.rejects(fetch(url), url);
  assert.deepEqual([r.findings, r.compared], [[], false]); assert.match(r.not_compared, /came to a stop: it went round without doing anything any more\. That is a fault of the wrkr and not of your change/);
  return r;
}

// The way of a verify with everything in it but the browser: the app is started twice, the pages and the walk are made up.
test('verify: what a walk came to goes into the result, whether it ended by itself or was ended', async () => {
  const load = async (_, path) => ({ path, status: 200, at: path, outline: { textLength: 9, sameOrigin: [] }, change: { files: ['score.js'], ran: [], work: 1 }, problems: { thrown: [], console: [], failed: [] } });
  const got = (stopped, note) => ({ raw: [], always: new Set(), wavers: new Set(), kept: false, states: 3, notes: [note], record: { actions: 7, stopped, lines: [], unread: [{ what: 'a drawing', name: '', at: ['/'], ran: true }] } }), launch = async () => ({ close: async () => {} });
  const walked = (explore, more = {}) => changed('tutorial', 'score.js', 'n > 9 ? 9 : n', 'Math.min(n, 9)', { launch, load, explore, ...more });
  const r = await walked(async (sides, from, { minutes, reached }) => { assert.deepEqual([sides.map((s) => s.name), from, minutes], [['base', 'head'], ['/'], new Watch().minutes]); reached(() => got('cut', ''), () => ({ steps: 0, apart: [] })); return got(null, 'it came to its end'); });
  assert.deepEqual(r.walks.map((w) => [w.actions, w.stopped]), [[7, null]]); assert.deepEqual(r.unread.map((x) => x.what), ['a drawing']); assert.ok(r.notes.includes('it came to its end'), r.notes.join('\n'));
  const e = await walked(async (_, __, { reached }) => { reached((why) => got('cut', why), () => ({ steps: 7, apart: [] })); return never(); }, { watch: new Watch({ every: 50 }), maxMinutes: 0.02 });
  assert.deepEqual(e.walks.map((w) => [w.actions, w.stopped]), [[7, 'cut']]); assert.match(e.notes.join('\n'), /waited for something that never came/);
});

test('verify: it goes round for good before the first page: said, and nothing of it is left', async () => {
  assert.match((await whole('launch')).notes.join('\n'), /The last it said was: (head|base): serving at/);
});

test('verify: a walk that goes round for good is ended, what it came to is told, and nothing of it is left', { skip, timeout: 300_000 }, async () => {
  const steps = /The walk through the app had done (\d+) steps? and had seen no difference by then/.exec((await whole('walk')).notes.join('\n'))?.[1];
  assert.ok(steps && Number(steps) <= 2, `${steps} steps were told, and it went round after the second`);   // (what it had reached is said once a second)
});

test('verify: --max-minutes ends the walk, and that is said', { skip, timeout: 300_000 }, async () => {
  const r = await changed('timer', 'session.js', 'tasks.filter((t) => !t.done).length', 'tasks.reduce((n, t) => (t.done ? n : n + 1), 0)', { maxMinutes: 0.1 });
  assert.equal(r.walks[0].stopped, 'clock'); assert.match(r.notes.join('\n'), /the check stopped after 6 s/);
});

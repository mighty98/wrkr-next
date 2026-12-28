// The project's own tests, run on both versions: they bring real values, real objects and the right start of everything.
// Which of them come to the change, the first run on the version before it says. Those run on the version with the change too,
// as they were before it, and where one of them gives a function of the change the same and gets something else, there it
// differs. (Whether a test passes is no news here: the project's own checks say that.)
//
// The guest does what the language needs for that (guest.py `Suite`). It runs in a copy of the project that is made for it.
import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { cpSync, existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { checkoutNow } from '../git.js';
import { compareRuns, encode } from './calls.js';
import { givenTo } from './ci.js';
import { SEEDS, runTests } from './guests.js';

const git = (root, ...args) => spawnSync('git', args, { cwd: root, windowsHide: true, maxBuffer: 1 << 28 });

/** What Python loads and git does not keep: a file with the version that a build wrote, a library that was compiled in its place. Both copies get it. */
const BUILT = ['*.py', '*.so', '*.pyd'];
function bringBuilt(root, dir) {
  const { stdout } = git(root, 'ls-files', '-o', '-i', '--exclude-standard', '-z', '--', ...BUILT.map((x) => `:(glob)**/${x}`)), homes = new Map();
  // (A folder with a pyvenv.cfg in it, or below one, is an environment, and no part of the project.)
  const away = (d) => { if (!homes.has(d)) homes.set(d, /(^|\/)node_modules$/.test(d) || existsSync(join(root, d, 'pyvenv.cfg')) || (d !== '.' && away(dirname(d)))); return homes.get(d); };
  for (const p of stdout.toString().split('\0')) if (p && !p.startsWith('.wrkr/') && !away(dirname(p)) && !existsSync(join(dir, p))) { mkdirSync(dirname(join(dir, p)), { recursive: true }); cpSync(join(root, p), join(dir, p)); }
}

/** The tests of the version before, in place of those the change brings. Returns the paths of the ones that are not the same. */
function testsAsBefore(root, change, dir, isTest) {
  const mine = change.files.filter((f) => isTest(f.path) && f.status !== 'A').map((f) => f.path);
  for (const p of mine) { const { status, stdout } = git(root, 'show', `${change.mergeBase}:${p}`); if (status === 0) { mkdirSync(dirname(join(dir, p)), { recursive: true }); writeFileSync(join(dir, p), stdout); } }
  return mine;
}

/** What a call was given, to be found again on the other version. */
const givenOf = (r) => JSON.stringify([r.of, r.named]);
/**
 * The calls of one test, of base with those of head that are the same: [[of base or null, of head or null]]. The first that is given something goes
 * with the first that is given the same there. What is left goes together in the order it came: then the two were given different things.
 */
export function pairs(base, head) {
  const waiting = Map.groupBy(head, givenOf), out = [], rest = [];
  for (const b of base) { const h = waiting.get(givenOf(b))?.shift(); if (h) out.push([b, h]); else rest.push(b); }
  const left = Map.groupBy([...waiting.values()].flat().sort((x, y) => x.nth - y.nth), (r) => r.of.join());
  for (const b of rest) out.push([b, left.get(b.of.join())?.shift() ?? null]);
  return [...out, ...[...left.values()].flat().map((h) => [null, h])];
}

const quiet = (r) => (r.value === null || r.value?.$ === 'undefined') && !r.printed && !r.effects?.calls && encode(r.effects?.args) === encode(Object.values(r.named));

/**
 * noted: { path: [names of functions] }. marked: the marks of both versions (lines.js). seconds: what there is for all of it.
 * Resolves to { none: why not } or { rows: [{ of: [path, name], at, input, end, ran, ... }] as compareRuns gives them, base, head: [the answer by `at`], loaded: the marks that ran before any test, notes: [what is to be said] }.
 */
export async function compareTests({ root, change, checkout, noted, marked, seconds, isTest, first, log }) {
  const until = Date.now() + seconds * 1000, left = () => (until - Date.now()) / 1000, at = join(tmpdir(), `wrkr-verify-tests-${change.mergeBase.slice(0, 8)}-${randomBytes(3).toString('hex')}`), made = [], notes = [];
  const run = (i, seed, more) => runTests({ lang: 'python', root: made[i].dir, home: root, noted, marked: marked[i], seed, limitMs: left() * 1000 + 5000, question: { seconds: left(), args, ...more } });
  // (As the project's own checks start them. Where that does not start here, as its settings alone say.)
  let args = givenTo(root, 'pytest') ?? [];
  try {
    made.push(checkout(root, change.mergeBase, `${at}-base`, { log }));
    made.push(checkoutNow(root, `${at}-head`, { log }));
    for (const { dir } of made) bringBuilt(root, dir);
    const changed = testsAsBefore(root, change, made[1].dir, isTest);
    // (Those that come to the change run three times more: here, and on both once again where they differ.)
    let b = await run(0, SEEDS[0], { first, again: 3 });
    if (b.none && args.length) { const { none } = b; args = []; b = await run(0, SEEDS[0], { first, again: 3 }); if (b.none && b.none !== none) b.none += `; and as its own checks start them: ${none}`; }
    if (b.none) return b;
    const hung = b.tests.filter((t) => t.outcome === 'stopped').map((t) => t.name), came = b.tests.filter((t) => t.came.length && !hung.includes(t.name)).map((t) => t.name), count = (n) => `${n} test${n === 1 ? '' : 's'}`;
    log(`  tests: ${b.suite.ran} of ${b.suite.all} ran on the version before, ${came.length} of them come to the change`);
    if (b.suite.late) notes.push(`${count(b.suite.late)} of the project ${b.suite.late === 1 ? 'was' : 'were'} not run, the time was over`);
    if (hung.length) notes.push(`${count(hung.length)} of the project took over half of the time there was, and ${hung.length === 1 ? 'was' : 'were'} stopped (${hung.slice(0, 4).join(', ')})`);
    if (b.stopped) notes.push(`the run of the project's tests stopped before its end, ${b.stopped}`);
    if (b.suite.broken?.length) notes.push(`${b.suite.broken.length} file${b.suite.broken.length === 1 ? '' : 's'} of tests could not be loaded here (${b.suite.broken.slice(0, 2).map(([f, why]) => `${f}: ${why}`).join('; ')})`);
    if (!came.length) return { rows: [], base: [], head: [], loaded: b.ran, notes };
    const ask = (i, seed, only) => run(i, seed, { only, files: [...new Set(only.map((t) => t.split('::')[0]))] }), h = await ask(1, SEEDS[0], came);
    if (h.none) return h;
    if (h.stopped) notes.push(`the run of the project's tests with the change stopped before its end, ${h.stopped}`);
    const told = new Set(changed), moved = came.filter((t) => told.has(t.split('::')[0]));
    if (moved.length) notes.push(`${count(moved.length)} that ${moved.length === 1 ? 'comes' : 'come'} to the change ${moved.length === 1 ? 'stands' : 'stand'} in a file that the change also touches, and ran as before it (${[...new Set(moved.map((t) => t.split('::')[0]))].slice(0, 4).join(', ')})`);
    const unfinished = [...b.tests, ...h.tests].flatMap((t) => Object.keys(t.unfinished)), skipped = b.tests.reduce((n, t) => n + t.came.reduce((m, [, , k]) => m + k, 0), 0) - b.calls.length;
    if (unfinished.length) notes.push(`calls that still went on when their test was over were not compared (${[...new Set(unfinished)].slice(0, 4).join(', ')})`);
    if (skipped - unfinished.length > 0) notes.push(`${skipped} calls of the project's tests were counted and not compared, as writing down what they give takes time`);

    const of = (r) => Map.groupBy(r.calls, (x) => x.test), base = of(b), head = of(h), both = came.flatMap((t) => pairs(base.get(t) ?? [], head.get(t) ?? []));
    const inputs = both.map(([x, y]) => { const r = x ?? y; return { args: { $test: { name: r.test, call: r.nth - 1 }, given: [], named: r.named }, mined: !told.has(r.test.split('::')[0]), of: r.of }; });
    const answer = (r) => { if (!r) return { away: true }; const { test, of: _, nth, ...rest } = r; return { ...rest, still: quiet(r) }; };
    const sides = [[both.map(([x]) => answer(x))], [both.map(([, y]) => answer(y))]], open = new Set();
    let rows = compareRuns({ inputs, base: sides[0], head: sides[1] });
    const unsure = (r) => ['differs', 'otherwise'].includes(r.end), once = () => { for (const k of open) rows[k] = { ...rows[k], end: 'alone' }; };
    for (const r of rows) if (unsure(r)) open.add(r.at);
    // What differs is asked again, with other random numbers and another clock: what is not the same again says nothing.
    for (const [n, seed] of SEEDS.slice(1).entries()) {
      if (!open.size) break;
      if (left() <= 0) { if (!n) once(); break; }
      const only = [...new Set([...open].map((k) => (both[k][0] ?? both[k][1]).test))], since = Date.now();
      const again = await Promise.all([ask(0, seed, only), ask(1, seed, only)]);
      if (again.some((r) => r.none || r.stopped || r.suite.late)) { if (!n) once(); break; }
      for (const [i, r] of again.entries()) { const found = new Map((r.calls ?? []).map((x) => [`${x.test}\0${x.of}\0${x.nth}`, x])); sides[i].push(both.map((p) => (p[i] && only.includes(p[i].test) ? answer(found.get(`${p[i].test}\0${p[i].of}\0${p[i].nth}`)) : null))); }
      const now = compareRuns({ inputs, base: sides[0], head: sides[1] });
      rows = rows.map((r) => (open.has(r.at) ? now[r.at] : r));
      for (const k of [...open]) if (!unsure(now[k])) open.delete(k);
      if (left() < 2 * (Date.now() - since) / 1000) { if (open.size) notes.push(`what differs in the calls of the project's tests was seen ${n + 2} times on each version, and not more often, the time was over`); break; }
    }
    for (const r of rows) { r.of = inputs[r.at].of; r.ran = [...sides[0][0][r.at].ran ?? [], ...sides[1][0][r.at].ran ?? []]; r.unwatched = true; }
    return { rows, base: sides[0][0], head: sides[1][0], loaded: [...b.ran, ...h.ran], notes };
  } finally { for (const m of made) { try { m.remove(); } catch { rmSync(m.dir, { recursive: true, force: true }); } } }
}

// Running a project's own tests and reading what the runner says: the one place for it, used by the
// proof of code fixes (code.js) and of page fixes (agent/gates.js).
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

/** Run a program with arguments, or (args null) a command line as a person types it. */
export function run(cmd, args, { cwd, timeoutMs = 10 * 60_000, env } = {}) {
  const shell = !args || (process.platform === 'win32' && /^(npm|npx|pnpm|yarn)$/.test(cmd));
  const t0 = Date.now();
  // A test runner's own context (NODE_TEST_CONTEXT) would make a child `node --test` report to it and exit 0.
  const e = { ...process.env, CI: '1', FORCE_COLOR: '0', ...env };
  delete e.NODE_TEST_CONTEXT;
  const r = spawnSync(cmd, args ?? [], { cwd, encoding: 'utf8', timeout: timeoutMs, shell, windowsHide: true, env: e, maxBuffer: 64 * 1024 * 1024 });
  const out = `${r.stdout ?? ''}${r.stderr ?? ''}${r.error ? `\n${r.error.message}` : ''}`;
  return { code: r.status ?? (r.error ? 127 : 1), out, ms: Date.now() - t0, ...(r.signal && { killed: r.signal }) };
}

export const show = (cmd, args) => [cmd, ...args].join(' ');

let pyCache;
export function pythonBin() {
  if (pyCache) return pyCache;
  for (const c of process.platform === 'win32' ? ['python', 'py'] : ['python3', 'python']) {
    if (spawnSync(c, ['--version'], { encoding: 'utf8', windowsHide: true }).status === 0) return (pyCache = c);
  }
  return (pyCache = 'python3');
}

const scriptsOf = (dir) => { try { return JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8')).scripts ?? {}; } catch { return null; } };

/** The project's build, as a command line. */
export const buildCommand = (dir) => (scriptsOf(dir)?.build ? 'npm run build' : null);

/** The project's own build and typecheck, if it has them. */
export function projectChecks(dir) {
  const checks = [];
  const s = scriptsOf(dir);
  if (s?.build) checks.push({ name: 'build', cmd: 'npm', args: ['run', 'build', '--silent'] });
  if (s?.typecheck) checks.push({ name: 'typecheck', cmd: 'npm', args: ['run', 'typecheck', '--silent'] });
  else if (fs.existsSync(path.join(dir, 'tsconfig.json'))) {
    const tsc = path.join(dir, 'node_modules', 'typescript', 'bin', 'tsc');
    if (fs.existsSync(tsc)) checks.push({ name: 'typecheck', cmd: process.execPath, args: [tsc, '--noEmit', '-p', '.'] });
  }
  return checks;
}

/** The project's whole test suite, if it has one: npm test, or pytest. */
export function suiteCommand(dir) {
  const test = scriptsOf(dir)?.test;
  if (test && !/no test specified/.test(test)) return { cmd: 'npm', args: ['test', '--silent'], kind: 'npm' };
  const has = (f) => fs.existsSync(path.join(dir, f));
  const pyTests = has('pytest.ini') || has('tests') || has('test') && fs.readdirSync(path.join(dir, 'test')).some((f) => f.endsWith('.py'))
    || fs.readdirSync(dir).some((f) => /^test_.*\.py$|_test\.py$/.test(f)) || (has('pyproject.toml') && /\[tool\.pytest/.test(fs.readFileSync(path.join(dir, 'pyproject.toml'), 'utf8')));
  if (pyTests) return { cmd: pythonBin(), args: ['-m', 'pytest', '-q', '-rf', '-p', 'no:cacheprovider'], kind: 'pytest' };
  return null;
}

// A line that names a failing test: vitest, jest, mocha, node:test (TAP and spec), playwright and its
// GitHub reporter, pytest.
const FAILING = [
  /^\s*(?:FAIL|×|✗|✕|✘|✖)\s+(.+?)(?:\s+\(?\d[\d.]*m?s\)?)?\s*$/,
  /^\s*●\s+(.+›.+?)\s*$/,
  /^\s*not ok \d+ - (.+?)\s*$/,
  /^\s*\d+\) \[[\w-]+\] › (.+?)\s*$/,
  /^::error\b.*?title=\[[\w-]+\] › (.+?)(?:,line=\d+.*)?::/,
  /^FAILED (\S+)/,
];

// The line in which each of these runners counts its tests, as a whole line: a number beside the word "passed" stands in the
// output of many programs that test nothing. (Vitest and jest count their test files and snapshots on lines of their own.)
const word = (...l) => (t) => l.reduce((n, w) => n + Number(new RegExp(`(\\d+) ${w}\\b`).exec(t)?.[1] ?? 0), 0);
const counts = (passed, failed, other) => (m) => ({ passed: word(...passed)(m[1]), failed: word(...failed)(m[1]), other: word(...other)(m[1]) });
const COUNTS = [
  [/^\s*Tests:?\s+((?:\d+ [a-z ]+(?:, | \| )?)+)(?: \(\d+\))?\s*$/gm, counts(['passed'], ['failed'], ['skipped', 'todo', 'pending'])],                          // jest, vitest
  [/^(?:=+ )?((?:\d+ [a-z]+,? )+)in [\d.:]+ ?s\b.*$/gm, counts(['passed', 'xpassed'], ['failed', 'errors?'], ['skipped', 'xfailed', 'deselected'])],               // pytest
  [/^(?:# |ℹ )((?:pass|fail|cancelled|skipped|todo) \d+)\s*$/gm, (m) => { const [k, n] = m[1].split(' '); return { passed: 0, failed: 0, other: 0, [{ pass: 'passed', fail: 'failed', cancelled: 'failed' }[k] ?? 'other']: Number(n) }; }], // node:test
  [/^\s*(\d+ (?:passing|failing|pending))\b(?: \([\d.]+\s?m?s?\))?\s*$/gm, counts(['passing'], ['failing'], ['pending'])],                                        // mocha
  [/^\s+(\d+ (?:passed|failed|flaky|skipped|did not run|interrupted))(?: \([\d.]+m?s?\))?\s*$/gm, counts(['passed', 'flaky'], ['failed', 'interrupted'], ['skipped', 'did not run'])], // playwright
  [/^test result: \w+\. (\d+ passed; \d+ failed; \d+ ignored)/gm, counts(['passed'], ['failed'], ['ignored'])],                                                      // cargo
];

/** What a test run printed: { passed, failed, other: skipped and the like, failing: names }. All of its runners together; null where none of them counted. */
export function readRun(out) {
  const plain = out.replace(/\x1b\[[0-9;]*m/g, '');
  const failing = new Set();
  for (const line of plain.split(/\r?\n/)) {
    const m = FAILING.map((re) => re.exec(line)).find(Boolean);
    const name = m?.[1].replace(/\s*\(\d+ tests? \| \d+ failed\).*$/, '').replace(/\s*─+$/, '').trim();
    // (node:test heads its list of failures with "✖ failing tests:")
    if (name && name !== 'failing tests:') failing.add(name);
  }
  const all = COUNTS.flatMap(([re, read]) => [...plain.matchAll(re)].map(read)), sum = (k) => (all.length ? all.reduce((n, c) => n + c[k], 0) : null);
  return { passed: sum('passed'), failed: sum('failed'), other: sum('other'), failing };
}

/**
 * What became of a command that runs tests, the one answer everything said about it is made from:
 *   passed       it ended without an error, and passed tests were read in what it printed;
 *   failed       it names the tests that failed;
 *   unreadable   tests ran, and which of them failed cannot be read, or it was stopped before its end;
 *   no test      it ended, and names no test and counts none: whatever its exit code, nothing is known to have been tested;
 *   not started  the shell found no such command.
 * (Windows ends a missing command like any other failure: there it is "no test".)
 * `said`: the last thing it printed that has words in it.
 */
export function outcome(r) {
  const { passed, failed, other, failing } = readRun(r.out), names = r.code !== 0 || failed ? [...failing].sort() : [], read = (passed ?? 0) + (failed ?? 0) > 0 || names.length > 0;
  const state = r.killed ? 'unreadable'
    : !read ? ([126, 127, 9009].includes(r.code) ? 'not started' : 'no test')
      : r.code === 0 && !names.length ? (passed ? 'passed' : 'no test')
        : names.length ? 'failed' : 'unreadable';
  const said = r.killed ? `stopped by ${r.killed}` : r.out.replace(/\x1b\[[0-9;]*m/g, '').split(/\r?\n/).map((l) => l.trim()).filter((l) => /\p{L}{2}/u.test(l)).at(-1)?.slice(0, 160) ?? '';
  return { state, code: r.code, passed, failed, ...(other && { other }), failing: names, said };
}

const others = (o) => (o.other ? `, ${o.other} skipped` : '');
/** The same in words, after the command's name. (Of what is kept of it only what says something is there: `kept`.) */
const WORDS = {
  passed: (o) => `${o.passed} passed${o.failed ? `, ${o.failed} failed, and it ended without an error` : ''}${others(o)}`,
  failed: (o) => `${o.failing.length} failed by name, ${o.passed ? `${o.passed} passed` : 'and no test is known to have passed'}${others(o)}`,
  unreadable: (o) => `failed, and which tests failed could not be read (${o.said})`,
  'no test': (o) => `ended with exit code ${o.code}, and no test could be read in what it printed${o.said ? ` (${o.said})` : ''}`,
  'not started': (o) => `did not start (${o.said})`,
  'not run': (o) => `not run (${o.said})`,
};
export const told = (o) => WORDS[o.state](o);

/** What a run writes down of a command that ran tests. */
export const kept = ({ cmd, state, code, passed, failed, other, failing, said, seconds, specs, of, skipped, tail }) => ({ cmd, state, code, ...(passed != null && { passed }), ...(failed && { failed }), ...(other && { other }), ...(failing.length && { failing }), ...(state !== 'passed' && { said, tail }), seconds, ...(of && { specs, of }), ...(skipped && { skipped }) });

/**
 * What the project's tests say about a fix that made none of them worse, for beside the word "proven". parts: what they said on
 * the unchanged project, those that were read again with the fix; left: what was not run or could not be read.
 */
export function stood(parts, left = []) {
  const n = (k) => parts.reduce((s, p) => s + (k(p) ?? 0), 0), passed = n((p) => p.passed), failed = n((p) => p.failed || p.failing?.length), skipped = n((p) => p.other);
  const rest = [failed && `${failed} failed without the fix as well`, skipped && `${skipped} the project skips`, left.length && `not run or not readable: ${left.join(', ')}`].filter(Boolean).join('; ');
  return `${passed ? `the ${passed === 1 ? 'one test' : `${passed} tests`} of the project that passed before still pass${passed === 1 ? 'es' : ''}` : 'no test of the project stands behind it'}${rest ? ` (${rest})` : ''}`;
}

/** Tests were read in it: only then does it say something about tests. */
export const testsRead = (o) => o.state === 'passed' || o.state === 'failed';

export function runSuite(dir) {
  const c = suiteCommand(dir);
  if (!c) return null;
  const r = run(c.cmd, c.args, { cwd: dir, timeoutMs: 20 * 60_000 });
  return { ...outcome(r), cmd: show(path.basename(c.cmd).replace(/\.exe$/i, ''), c.args), out: r.out };
}

/**
 * Tests unchanged or better: nothing that passed before fails now, and no fewer pass. null, or what is worse.
 * `part`: only some of them ran after, so how many is no comparison.
 */
export function suiteWorse(before, after, { part = false } = {}) {
  if (!before || !after) return null;
  if (testsRead(before) && !testsRead(after)) return `tests were read before, and now it ${told(after)}`;
  const was = new Set(before.failing);
  const newFail = [...(after.failing ?? [])].filter((t) => !was.has(t));
  if (newFail.length) return `${newFail.length} test(s) fail now that passed before: ${newFail.slice(0, 5).join('; ')}`;
  if (!part && before.passed != null && after.passed != null && after.passed < before.passed) return `${before.passed - after.passed} fewer test(s) pass (${before.passed} → ${after.passed})`;
  if (!part && before.failed != null && after.failed != null && after.failed > before.failed) return `${after.failed - before.failed} more test(s) fail (${before.failed} → ${after.failed})`;
  if (before.code === 0 && after.code !== 0) return 'the test suite passed before and fails now';
  return null;
}


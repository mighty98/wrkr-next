// wrkr fix on code review and security findings (fix/code.js), with a scripted model and a
// stand-in scanner; the real run (local Claude Code over ACP, the real security engine) is
// fix/code-accept.mjs.
import { spawnSync } from 'node:child_process';
import { hide } from '../engine/secrets/index.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fixOne, applyFix, groupDependencies, findingsOf, newerVersion, stillThere, LABEL, applyEdits, fixText } from './code.js';
import { FIXTURES, writeFixture } from './code-fixtures.js';
import { makeTools } from '../cli/mcp-tools.js';

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'wrkr-fix-test-'));
const read = (d, f) => fs.readFileSync(path.join(d, f), 'utf8');

// A model that answers from a script, one answer per call.
function scripted(...answers) {
  const seen = [];
  return { label: 'scripted', cost: () => 0, seen, async ask(p) { seen.push(p); const a = answers.shift(); if (!a) throw new Error('no more answers'); return a; }, close() {} };
}

// A stand-in for the security engine: the planted patterns, nothing else.
async function fakeScan(dir) {
  const findings = [];
  const users = path.join(dir, 'src/users.js');
  if (fs.existsSync(users) && /query\([^)]*\+\s*req\.query/.test(fs.readFileSync(users, 'utf8'))) findings.push(FIXTURES['sql-injection'].finding);
  const pj = JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8'));
  if (pj.dependencies?.lodash === '4.17.15') {
    for (const adv of ['GHSA-p6mc-m468-83gw', 'GHSA-35jh-r3h4-6jhm']) findings.push({ id: `security:${adv}`, rule: 'vulnerable-dependency', file: 'package.json', line: 1, dependency: { package: 'lodash', version: '4.17.15', manifest: 'package.json', ecosystem: 'npm', advisory: adv, fixed_in: adv.startsWith('GHSA-p6') ? '4.17.19' : '4.17.21' } });
  }
  return { findings };
}

const OFF_BY_ONE_FIX = { find: 'i < values.length - 1; i++', replace: 'i < values.length; i++' };
const LASTN_TEST = { file: 'test/wrkr-fix-lastn.test.mjs', content: "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { lastN } from '../src/stats.js';\ntest('lastN keeps the newest', () => { assert.deepEqual(lastN([1, 2, 3], 2), [2, 3]); });\n" };

test('off-by-one: the test fails before and passes after, build green: proven; the repository is untouched until applied', async () => {
  const dir = tmp();
  const fx = writeFixture('off-by-one', dir);
  const model = scripted({ kind: 'patch', explanation: 'The loop stopped one short.', edits: [{ file: 'src/stats.js', ...OFF_BY_ONE_FIX }], test: LASTN_TEST });
  const r = await fixOne({ root: dir, area: 'review', finding: fx.finding, model });
  assert.equal(r.label, LABEL.proven, r.why);
  assert.deepEqual(r.steps.map((s) => `${s.name}: ${s.result}`), ['repro before: failed, as it should', 'syntax: fine', 'repro after: passed', 'build: green', 'tests: unchanged or better']);
  assert.equal(r.backing, "a test the AI wrote failed before it and passes after it; build green; the one test of the project that passed before still passes");
  assert.match(r.diff, /^--- a\/src\/stats\.js$/m);
  assert.match(r.diff, /^-.*i < values\.length - 1; i\+\+/m);
  assert.match(r.diff, /^\+\+\+ b\/test\/wrkr-fix-lastn\.test\.mjs$/m);
  assert.match(model.seen[0], /lastN drops the newest value/);
  assert.match(model.seen[0], /=== src\/stats\.js ===/);
  assert.match(read(dir, 'src/stats.js'), /values\.length - 1/, 'not applied yet');
  assert.ok(!fs.existsSync(path.join(dir, 'test/wrkr-fix-lastn.test.mjs')));
  const a = applyFix(dir, r);
  assert.ok(a.ok);
  assert.doesNotMatch(read(dir, 'src/stats.js'), /values\.length - 1/);
  assert.ok(fs.existsSync(path.join(dir, 'test/wrkr-fix-lastn.test.mjs')));
  assert.equal(applyFix(dir, r).ok, false, 'a second apply is refused: the files changed since');
});

test('a line with a secret in it: the model sees a word and answers with it, the file gets the secret back', async () => {
  const dir = tmp(), fx = writeFixture('off-by-one', dir), key = ['ghp', 'a1B2'.repeat(9)].join('_'), file = path.join(dir, 'src/stats.js');
  fs.writeFileSync(file, read(dir, 'src/stats.js').replace('i < values.length - 1; i++', `i < values.length - 1; i++ /* '${key}' */`));
  spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qam', 'key'], { cwd: dir });
  const model = scripted({ kind: 'patch', explanation: 'x', edits: [{ file: 'src/stats.js', find: "i < values.length - 1; i++ /* '[a GitHub token]' */", replace: "i < values.length; i++ /* '[a GitHub token]' */" }], test: LASTN_TEST });
  hide(read(dir, 'src/stats.js'));   // (what every way to a model does)
  const r = await fixOne({ root: dir, area: 'review', finding: fx.finding, model });
  assert.equal(r.label, LABEL.proven, r.why);
  assert.ok(r.changed['src/stats.js'][1].includes(`i < values.length; i++ /* '${key}' */`));
});

test('a test that passes on the buggy code goes back to the model once; the second answer is proven', async () => {
  const dir = tmp();
  const fx = writeFixture('off-by-one', dir);
  const weak = { file: 'test/weak.test.mjs', content: "import test from 'node:test';\nimport { sum } from '../src/stats.js';\ntest('x', () => { if (sum([1]) !== 1) throw new Error(); });\n" };
  const model = scripted(
    { kind: 'patch', explanation: 'x', edits: [{ file: 'src/stats.js', ...OFF_BY_ONE_FIX }], test: weak },
    { kind: 'patch', explanation: 'x', edits: [{ file: 'src/stats.js', ...OFF_BY_ONE_FIX }], test: LASTN_TEST },
  );
  const r = await fixOne({ root: dir, area: 'review', finding: fx.finding, model });
  assert.equal(r.label, LABEL.proven);
  assert.equal(r.attempts, 2);
  assert.match(model.seen[1], /did not pass the proof: the test passed on the code as it is/);
  assert.doesNotMatch(r.diff, /weak\.test/);
});

test('a patch that breaks the build is not proven, with why; no test at all is not proven either', async () => {
  const dir = tmp();
  const fx = writeFixture('off-by-one', dir);
  const broken = { kind: 'patch', explanation: 'x', edits: [{ file: 'src/stats.js', find: OFF_BY_ONE_FIX.find, replace: 'i < values.length; i++) { let a; let a; } for (; false;' }], test: LASTN_TEST };
  const r = await fixOne({ root: dir, area: 'review', finding: fx.finding, model: scripted(broken, broken) });
  assert.equal(r.label, LABEL.unproven);
  assert.match(r.why, /the test still fails|the build fails/);
  const r2 = await fixOne({ root: dir, area: 'review', finding: fx.finding, model: scripted(...[1, 2].map(() => ({ kind: 'patch', explanation: 'x', edits: [{ file: 'src/stats.js', ...OFF_BY_ONE_FIX }], test: null }))) });
  assert.equal(r2.label, LABEL.unproven);
  assert.match(r2.why, /no test showed the problem/);
  assert.equal(r.diff + r2.diff, '', 'a patch that is not proven is not offered');
});

test('SQL injection: fires before, gone on the re-scan after, build green: proven', async () => {
  const dir = tmp();
  const fx = writeFixture('sql-injection', dir);
  const model = scripted({ kind: 'patch', explanation: 'Bind the name as a parameter.', edits: [{ file: 'src/users.js', find: `db.query("SELECT id, name FROM users WHERE name = '" + req.query.name + "'")`, replace: "db.query('SELECT id, name FROM users WHERE name = ?', [req.query.name])" }], test: null });
  const r = await fixOne({ root: dir, area: 'security', finding: fx.finding, model, scan: fakeScan });
  assert.equal(r.label, LABEL.proven, r.why);
  assert.deepEqual(r.steps.map((s) => `${s.name}: ${s.result}`), ['scan before: reported, as expected', 'syntax: fine', 're-scan: gone', 'build: green', 'tests: none in this project']);
  assert.match(fixText(r), /^PROVEN: .*\nWhat stands behind it: a new scan no longer finds it; build green; no tests in this project\./);
});

test('an edit that is no program any more is not proven, though the scan finds nothing in it', async () => {
  const dir = tmp(), fx = writeFixture('sql-injection', dir), pkg = JSON.parse(read(dir, 'package.json'));
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ ...pkg, scripts: {} })); // (nothing builds it)
  const line = read(dir, 'src/users.js').split('\n').find((l) => l.includes('req.query.name'));
  const model = scripted({ kind: 'patch', explanation: 'x', edits: [{ file: 'src/users.js', find: line.trim(), replace: 'db.query("SELECT 1", [;' }] });
  const r = await fixOne({ root: dir, area: 'security', finding: fx.finding, attempts: 1, model, scan: fakeScan });
  assert.equal(r.label, LABEL.unproven);
  assert.match(r.why, /src\/users\.js has a syntax error after the edits/);
});

test('SQL injection: an edit that leaves the concatenation still fires: not proven after the retry', async () => {
  const dir = tmp();
  const fx = writeFixture('sql-injection', dir);
  const noop = { kind: 'patch', explanation: 'x', edits: [{ file: 'src/users.js', find: 'ORDER BY id', replace: 'ORDER BY id ASC' }], test: null };
  const r = await fixOne({ root: dir, area: 'security', finding: fx.finding, model: scripted(noop, noop), scan: fakeScan });
  assert.equal(r.label, LABEL.unproven);
  assert.match(r.why, /still reports it/);
});

test('vulnerable dependency: the advisories of one package are one fix to the highest fixed version; proven by the re-scan', async () => {
  const dir = tmp();
  writeFixture('vulnerable-dependency', dir);
  const { findings } = await fakeScan(dir);
  const items = groupDependencies(findings.map((f) => ({ area: 'security', finding: f })));
  assert.equal(items.length, 1);
  assert.equal(items[0].finding.group.length, 2);
  assert.equal(items[0].finding.dependency.fixed_in, '4.17.21');
  const model = scripted({ kind: 'patch', explanation: 'Upgrade lodash.', edits: [{ file: 'package.json', find: '"lodash": "4.17.15"', replace: '"lodash": "4.17.21"' }], test: null });
  const r = await fixOne({ root: dir, area: 'security', finding: items[0].finding, model, scan: fakeScan });
  assert.equal(r.label, LABEL.proven, r.why);
  assert.match(model.seen[0], /upgrade to 4\.17\.21 or later/);
  assert.match(r.diff, /^\+.*"lodash": "4\.17\.21"/m);
});

test('no AI, or the model says no safe change: a suggestion with the advice', async () => {
  const dir = tmp();
  const fx = writeFixture('sql-injection', dir);
  const r = await fixOne({ root: dir, area: 'security', finding: fx.finding, model: null, scan: fakeScan });
  assert.equal(r.label, LABEL.suggestion);
  assert.match(r.why, /no AI is set up/);
  assert.match(r.explanation, /parameterized/);
  const r2 = await fixOne({ root: dir, area: 'security', finding: fx.finding, model: scripted({ kind: 'suggestion', explanation: 'Needs a schema change.', edits: [] }), scan: fakeScan });
  assert.equal(r2.label, LABEL.suggestion);
  assert.equal(r2.explanation, 'Needs a schema change.');
});

test('edits: exactly one match, CRLF files keep CRLF, nothing outside the repository', () => {
  const dir = tmp();
  fs.writeFileSync(path.join(dir, 'a.js'), 'x = 1;\r\ny = 2;\r\n');
  const r = applyEdits(dir, [{ file: 'a.js', find: 'x = 1;\ny = 2;', replace: 'x = 1;\ny = 3;' }]);
  assert.equal(r.error, undefined);
  assert.equal(read(dir, 'a.js'), 'x = 1;\r\ny = 3;\r\n');
  assert.match(applyEdits(dir, [{ file: 'a.js', find: 'z', replace: '' }]).error, /occurs 0 times/);
  assert.match(applyEdits(dir, [{ file: '../evil.js', find: '', replace: 'x' }]).error, /outside the repository/);
});

test('findings of a report, versions, matching after a re-scan', () => {
  const rep = { check: 'security', findings: [{ id: 'security:1', rule: 'r' }], details: { unreachable: [{ id: 'security:2', rule: 'vulnerable-dependency' }] } };
  assert.deepEqual(findingsOf(rep).map((x) => `${x.area}:${x.finding.id}`), ['security:security:1', 'security:security:2']);
  assert.deepEqual(findingsOf({ area: 'review', result: { findings: [{ id: 'a' }] } }).map((x) => x.area), ['review']);
  const check = { schema: 'wrkr.check/v1', runs: [{ check: 'security', findings: [{ id: 'security:1' }], result: { findings: [{ id: 'security:1', dependency: { package: 'p' } }] } }] };
  assert.equal(findingsOf(check)[0].finding.dependency.package, 'p');
  const norm = findingsOf({ schema: 'wrkr.check/v1', runs: [{ check: 'security', result: 'fail', findings: [{ id: 's:1', rule: 'vulnerable-dependency', file: 'package.json', title: 'lodash@4.17.15: GHSA-35jh-r3h4-6jhm', fix: { description: 'Upgrade lodash to 4.17.21 or later.' } }] }] });
  assert.deepEqual(norm[0].finding.dependency, { package: 'lodash', version: '4.17.15', advisory: 'GHSA-35jh-r3h4-6jhm', fixed_in: '4.17.21', manifest: 'package.json', ecosystem: 'npm' });
  assert.equal(newerVersion('4.17.19', '4.17.21'), '4.17.21');
  assert.equal(newerVersion('1.10.0', '1.9.9'), '1.10.0');
  assert.ok(stillThere({ id: 'a', rule: 'sql-injection', file: 'x.js', line: 10 }, [{ id: 'a', rule: 'sql-injection', file: 'x.js', line: 42 }]), 'the same finding, moved down');
  assert.ok(!stillThere({ id: 'a', rule: 'sql-injection', file: 'x.js', line: 10 }, [{ id: 'b', rule: 'sql-injection', file: 'x.js', line: 12 }]), 'another one near it');
  assert.ok(stillThere({ rule: 'sql-injection', file: 'x.js' }, [{ id: 'b', rule: 'sql-injection', file: 'x.js', line: 12 }]), 'a finding with no id: the rule in the file');
});

test('MCP tool `fix`: same path; a report file; apply=true applies proven fixes only', async () => {
  const dir = tmp();
  const fx = writeFixture('off-by-one', dir);
  fs.writeFileSync(path.join(dir, 'review.json'), JSON.stringify({ schema: 'wrkr.report/v1', check: 'review', findings: [fx.finding] }));
  const deps = {
    root: dir, env: {}, log: () => {},
    resolveAi: async ({ flag }) => ({ source: 'agent', agent: flag?.split(':')[1] ?? 'claude', label: 'agent' }),
    fixModel: async (ai) => { assert.equal(ai.agent, 'claude'); return scripted({ kind: 'patch', explanation: 'Loop to the end.', edits: [{ file: 'src/stats.js', ...OFF_BY_ONE_FIX }], test: LASTN_TEST }); },
    securityScan: async () => ({ missing: true }),
  };
  const fix = makeTools(deps).find((t) => t.name === 'fix');
  const r = await fix.run({ report: 'review.json', agent: 'claude', apply: true });
  assert.ok(!r.isError, r.content[0].text);
  assert.match(r.content[0].text, /1 proven \(for 1 of them the project's own tests came out no worse than before\), 0 without a proven fix, 0 suggestion/);
  assert.match(r.content[0].text, /Applied to/);
  const data = JSON.parse(r.content[1].text);
  assert.equal(data.fixes[0].label, 'proven');
  assert.equal(data.fixes[0].applied, true);
  assert.doesNotMatch(read(dir, 'src/stats.js'), /values\.length - 1/);
});

// ---- the security gates (COMPETITOR-METHODS item 7): re-scan gone, no new findings, tests unchanged or better, build green

test('gate: a fix that brings a new finding is not proven', async () => {
  const dir = tmp();
  const fx = writeFixture('sql-injection', dir);
  const scan = async (d) => {
    const r = await fakeScan(d);
    if (/eval\(/.test(fs.readFileSync(path.join(d, 'src/users.js'), 'utf8'))) r.findings.push({ id: 'security:eval', rule: 'code-injection', file: 'src/users.js', line: 7 });
    return r;
  };
  const evil = { kind: 'patch', explanation: 'x', edits: [{ file: 'src/users.js', find: `db.query("SELECT id, name FROM users WHERE name = '" + req.query.name + "'")`, replace: "db.query(eval('`SELECT id, name FROM users WHERE name = ?`'), [req.query.name])" }], test: null };
  const r = await fixOne({ root: dir, area: 'security', finding: fx.finding, model: scripted(evil, evil), scan });
  assert.equal(r.label, LABEL.unproven);
  assert.match(r.why, /brings 1 new finding\(s\): code-injection in src\/users\.js:7/);
});

test('gate: a fix that breaks a test that passed before is not proven; the suite is reported', async () => {
  const dir = tmp();
  const fx = writeFixture('off-by-one', dir);
  // Fixes lastN but also breaks sum (its existing test then fails).
  const bad = { kind: 'patch', explanation: 'x', edits: [{ file: 'src/stats.js', ...OFF_BY_ONE_FIX }, { file: 'src/stats.js', find: 'total += v;', replace: 'total += v + 1;' }], test: LASTN_TEST };
  const r = await fixOne({ root: dir, area: 'review', finding: fx.finding, model: scripted(bad, bad) });
  assert.equal(r.label, LABEL.unproven);
  assert.match(r.why, /the tests got worse: 1 test\(s\) fail now that passed before: sum/);
  const good = await fixOne({ root: dir, area: 'review', finding: fx.finding, model: scripted({ kind: 'patch', explanation: 'x', edits: [{ file: 'src/stats.js', ...OFF_BY_ONE_FIX }], test: LASTN_TEST }) });
  assert.equal(good.label, LABEL.proven);
  const t = good.steps.find((s) => s.name === 'tests');
  assert.equal(t.result, 'unchanged or better');
  assert.match(t.detail, /2 passed, 0 failed \(before 1 \/ 0\)/);
});

test('suite output: node:test TAP and spec, pytest, jest', async () => {
  const { readRun, suiteWorse } = await import('./suite.js');
  const tap = readRun('ok 1 - a\nnot ok 2 - b thing\n# pass 1\n# fail 1\n');
  assert.deepEqual([tap.passed, tap.failed, [...tap.failing]], [1, 1, ['b thing']]);
  const spec = readRun('✔ a (1ms)\n✖ b thing (2ms)\nℹ pass 1\nℹ fail 1\n');
  assert.deepEqual([spec.passed, spec.failed, [...spec.failing]], [1, 1, ['b thing']]);
  const listed = readRun('✖ b thing (2ms)\nℹ pass 1\nℹ fail 1\n\n✖ failing tests:\n\n✖ b thing (2ms)\n');
  assert.deepEqual([...listed.failing], ['b thing'], 'the heading of the list is not a test');
  const py = readRun('FAILED tests/test_x.py::test_b - assert 1 == 2\n1 failed, 7 passed in 0.12s\n');
  assert.deepEqual([py.passed, py.failed, [...py.failing]], [7, 1, ['tests/test_x.py::test_b']]);
  const jest = readRun('Tests:       2 failed, 10 passed, 12 total\n');
  assert.deepEqual([jest.passed, jest.failed], [10, 2]);
  assert.equal(suiteWorse(py, readRun('8 passed in 0.1s\n')), null, 'better is fine');
  assert.match(suiteWorse(py, readRun('FAILED tests/test_x.py::test_c\n2 failed, 6 passed in 0.1s\n')), /test_c/);
  // A number beside the word "passed" is no test: a linter's summary, snapshots, test files, tests that were left out.
  const read = (out) => { const r = readRun(out); return [r.passed, r.failed, r.other]; };
  assert.deepEqual(read('12 passed checks\n12 passed\n'), [null, null, null]);
  assert.deepEqual(read('Tests:       3 skipped, 3 total\nSnapshots:   2 passed, 2 total\n'), [0, 0, 3]);
  assert.deepEqual(read(' Test Files  1 passed (1)\n      Tests  3 todo (3)\n'), [0, 0, 3]);
  assert.deepEqual(read('  1 failed\n    [chromium] › a.spec.ts:3:1 › x\n  4 passed (12.3s)\n'), [4, 1, 0]);
  assert.deepEqual(read('Tests:       5 passed, 5 total\n# pass 3\n# fail 0\n'), [8, 0, 0], 'two runners in one command');
});

test('a proving test that does not run, before or after, proves nothing', async () => {
  // It fails on the code as it is, and leaves itself out once the code is another: the runner ends with 0 and ran nothing.
  const dir = tmp(), fx = writeFixture('off-by-one', dir), edits = [{ file: 'src/stats.js', ...OFF_BY_ONE_FIX }];
  const shy = { file: 'test/shy.test.mjs', content: "import test from 'node:test';\nimport { readFileSync } from 'node:fs';\nconst was = readFileSync(new URL('../src/stats.js', import.meta.url), 'utf8').includes('values.length - 1');\ntest('lastN', { skip: !was }, () => { throw new Error('no'); });\n" };
  const r = await fixOne({ root: dir, area: 'review', finding: fx.finding, attempts: 1, model: scripted({ kind: 'patch', explanation: 'x', edits, test: shy }) });
  assert.equal(r.label, LABEL.unproven, JSON.stringify(r.steps));
  assert.match(r.why, /after the edits no test ran/);
  // It cannot be loaded before the edits, for they add what it asks for: node calls that one failed test, with the file's name. Nothing was tested.
  const asks = { file: 'test/new.test.mjs', content: "import test from 'node:test';\nimport { extra } from '../src/stats.js';\ntest('extra is there', () => { extra(); });\n" };
  const e = await fixOne({ root: dir, area: 'review', finding: fx.finding, attempts: 1, model: scripted({ kind: 'patch', explanation: 'x', edits: [{ file: 'src/stats.js', find: edits[0].find, replace: `${edits[0].find}` }, { file: 'src/stats.js', find: 'export function lastN', replace: 'export function extra() {}\nexport function lastN' }], test: asks }) });
  assert.equal(e.label, LABEL.unproven, JSON.stringify(e.steps));
  assert.match(e.why, /did not run on the code as it is: test\/new\.test\.mjs ended before a test in it ran/);
  // No test in it at all: that it does not end well shows no problem of the code.
  const none = { file: 'test_none.py', content: 'def check():\n    assert False\n' };
  const n = await fixOne({ root: dir, area: 'review', finding: fx.finding, attempts: 1, model: scripted({ kind: 'patch', explanation: 'x', edits, test: none }) });
  assert.equal(n.label, LABEL.unproven);
  assert.match(n.why, /the test did not run on the code as it is|the test passed on the code as it is/); // (the second where pytest is not installed: the file is run as a script then)
});

test('a suite that names no test is not called unchanged or better', async () => {
  const dir = tmp(), fx = writeFixture('off-by-one', dir), pkg = JSON.parse(read(dir, 'package.json'));
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ ...pkg, scripts: { ...pkg.scripts, test: 'node -e "console.log(1)"' } }));
  const model = () => scripted({ kind: 'patch', explanation: 'x', edits: [{ file: 'src/stats.js', ...OFF_BY_ONE_FIX }], test: LASTN_TEST });
  const r = await fixOne({ root: dir, area: 'review', finding: fx.finding, model: model() });
  assert.equal(r.label, LABEL.proven, 'the test written with it shows it');
  const t = r.steps.find((x) => x.name === 'tests');
  assert.equal(t.result, 'not known'); assert.match(t.detail, /no test could be read/);
});

// ---- the patch a finding came with

const OWN_PATCH = `--- a/src/users.js
+++ b/src/users.js
@@ -1,1 +1,1 @@
-FROM
+TO
`;

test('the patch a finding came with is proven like any other, and needs no AI; one that fails is not offered', async () => {
  const dir = tmp();
  const fx = writeFixture('sql-injection', dir);
  const line = read(dir, 'src/users.js').split('\n').find((l) => l.includes('req.query.name'));
  const at = read(dir, 'src/users.js').split('\n').indexOf(line) + 1;
  const patch = (to) => OWN_PATCH.replace('@@ -1,1 +1,1 @@', `@@ -${at},1 +${at},1 @@`).replace('-FROM', `-${line}`).replace('+TO', `+${to}`);
  const good = line.replace(`"SELECT id, name FROM users WHERE name = '" + req.query.name + "'"`, "'SELECT id, name FROM users WHERE name = ?', [req.query.name]");
  assert.notEqual(good, line);
  const r = await fixOne({ root: dir, area: 'security', finding: { ...fx.finding, fix: { patch: patch(good) } }, model: null, scan: fakeScan });
  assert.equal(r.label, LABEL.proven, r.why);
  assert.ok(applyFix(dir, r).ok);
  assert.ok(read(dir, 'src/users.js').includes(good));
  const dir2 = tmp();
  writeFixture('sql-injection', dir2);
  const bad = await fixOne({ root: dir2, area: 'security', finding: { ...fx.finding, fix: { patch: patch(`${line} // fixed`) } }, model: null, scan: fakeScan });
  assert.equal(bad.label, LABEL.unproven);
  assert.match(bad.why, /still reports it/);
  assert.equal(bad.diff, '');
  assert.equal(bad.changed, undefined);
  assert.ok(!read(dir2, 'src/users.js').includes('// fixed'));
});

test('MCP tool `fix_finding` with apply=true never writes a patch nobody proved', async () => {
  const dir = tmp();
  const fx = writeFixture('off-by-one', dir);
  const patch = `--- a/src/stats.js\n+++ b/src/stats.js\n@@ -1,1 +1,1 @@\n-${read(dir, 'src/stats.js').split('\n')[0]}\n+${read(dir, 'src/stats.js').split('\n')[0]} // hello\n`;
  fs.mkdirSync(path.join(dir, '.wrkr', 'latest'), { recursive: true });
  fs.writeFileSync(path.join(dir, '.wrkr', 'latest', 'review.json'), JSON.stringify({ area: 'review', result: { findings: [{ ...fx.finding, fix: { description: 'x', patch } }] } }));
  const before = read(dir, 'src/stats.js');
  const deps = { root: dir, env: {}, log: () => {}, resolveAi: async () => ({ source: 'none', label: 'no AI' }), fixModel: async () => null, securityScan: async () => ({ missing: true }) };
  const r = await makeTools(deps).find((t) => t.name === 'fix_finding').run({ id: fx.finding.id, apply: true });
  assert.match(r.content[0].text, /NO PROVEN FIX/);
  assert.match(r.content[0].text, /why not: no test showed the problem/);
  assert.equal(read(dir, 'src/stats.js'), before);
});

test('a copy has the source and the local settings, not what a build wrote, and hashes the same', async () => {
  const { copyRepo, removeCopy, sourceHash } = await import('./copy.js');
  const { buildCopy } = await import('./prove.js');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wrkr-copy-'));
  const put = (f, t) => { fs.mkdirSync(path.dirname(path.join(root, f)), { recursive: true }); fs.writeFileSync(path.join(root, f), t); };
  put('.gitignore', 'dist/\n.env\n'); put('build/config.js', 'module.exports = 1'); put('src/a.js', '1'); put('.env', 'KEY=x'); put('dist/index.html', 'old'); put('node_modules/dep/i.js', '1');
  const git = (...a) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...a], { cwd: root, stdio: 'pipe' });
  git('init', '-q'); git('add', '.'); git('commit', '-qm', 'one');
  const hash = sourceHash(root);
  const { dir, files } = copyRepo(root);
  const has = (f) => fs.existsSync(path.join(dir, f));
  assert.deepEqual([has('build/config.js'), has('src/a.js'), has('.env'), has('node_modules/dep/i.js'), has('dist')], [true, true, true, true, false]);
  assert.ok(!files.includes('.env'), 'a setting git ignores is copied, never listed to a model');
  put('dist/more.html', 'x');
  assert.equal(sourceHash(root), hash, 'what a build writes does not change the source');
  put('src/a.js', '2');
  assert.notEqual(sourceHash(root), hash);
  // a page the repository came with is not the page a build wrote
  fs.mkdirSync(path.join(dir, 'out')); fs.writeFileSync(path.join(dir, 'out', 'index.html'), 'kept');
  assert.throws(() => buildCopy(dir, { build: 'node -v' }), /build failed.*wrote nothing/);
  buildCopy(dir, { build: `node -e "require('fs').writeFileSync('out/index.html','new')"` });
  assert.throws(() => buildCopy(dir, { build: 'node -e "process.exit(3)"' }), /build failed.*exit 3/);
  removeCopy(dir);
  assert.ok(fs.existsSync(path.join(root, 'node_modules/dep/i.js')), 'nothing is deleted through the link');
  fs.rmSync(root, { recursive: true, force: true });
});

test('a run that breaks off leaves no copy, and nothing is deleted through its links', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wrkr-broke-')), out = path.join(root, '.wrkr', 'fix'), work = path.join(out, 'work');
  const put = (f, t) => { fs.mkdirSync(path.dirname(path.join(root, f)), { recursive: true }); fs.writeFileSync(path.join(root, f), t); };
  put('package.json', '{}'); put('index.html', '<p>x'); put('node_modules/dep/i.js', '1'); put('node_modules/.cache/x', 'its own');
  const run = (build, log) => spawnSync(process.execPath, ['--input-type=module', '-e', `import { existsSync } from 'node:fs';
    const { runFix } = await import(${JSON.stringify(new URL('./index.js', import.meta.url).href)});
    const dep = ${JSON.stringify(path.join(work, 'before', 'node_modules', 'dep', 'i.js'))};
    try { await runFix({ repo: ${JSON.stringify(root)}, out: ${JSON.stringify(out)}, build: ${JSON.stringify(build)}, log: (s) => { ${log} } }); } catch (e) { console.log(e.message.split('\\n')[0]); }`], { encoding: 'utf8' });
  const there = "if (/measure before/.test(s)) console.log('there', existsSync(dep));";
  const failed = run('node -e "process.exit(3)"', there), stopped = run('node -v', `${there} if (/measure before/.test(s)) process.exit(5);`);
  assert.match(failed.stdout, /there true[^]*build failed/);
  assert.match(stopped.stdout, /there true/);
  assert.equal(stopped.status, 5);
  assert.deepEqual([fs.existsSync(work), fs.existsSync(path.join(root, 'node_modules/dep/i.js'))], [false, true]);
  // (a link that leads into the project's packages is no place for what a tool keeps: each copy has its own)
  const { copyRepo, removeCopy } = await import('./copy.js'), { dir } = copyRepo(root);
  assert.equal(fs.existsSync(path.join(dir, 'node_modules/.cache')), false);
  removeCopy(dir); fs.rmSync(root, { recursive: true, force: true });
});

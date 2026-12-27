// The walkthrough in the one PR summary and learning from dismissals (.wrkr/learnings.json), for the
// command line.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { startMock, prState, TOKEN } from './githost/mock-hosts.js';
import { createHost } from './githost/index.js';
import { postSurface, surfaceSummary } from './pr-surface.js';
import { findingsOf, latestFindings, listRuns, makeRun, saveRun, dismiss } from './runs.js';
import { walkthroughOf, walkthroughMarkdown, overviewOf } from './walkthrough.js';
import { exactly, readLearnings, deleteLearning, LEARNINGS_FILE } from './learnings.js';
import { heldBefore } from './held.js';
import { makeTools } from './mcp-tools.js';

const finding = (file, line, title, id, extra = {}) => ({ id, file, line, severity: 'high', category: 'bug', title, message: 'It breaks.', status: 'checked', fingerprint: id, ...extra });

/** A @thewrkr/review report with the walkthrough its review call writes. */
const report = (findings = []) => ({
  schema: 'wrkr-review/1', mode: 'llm', findings,
  summary: {
    walkthrough: [
      { files: ['src/db/users.ts', 'src/db/orders.ts'], summary: 'Adds a lookup of orders by user id. The users query now joins orders.', changes: [{ path: 'src/db/users.ts', change: 'New join on orders, so one query returns a user\'s orders.' }, { path: 'src/db/orders.ts', change: 'Exports findOrdersByUser for the new route.' }] },
      { files: ['src/routes/orders.ts'], summary: 'Serves the orders at GET /users/:id/orders.' },
    ],
    files: [['src/db/users.ts', 'modified', 12, 1], ['src/db/orders.ts', 'modified', 11, 0], ['src/routes/orders.ts', 'added', 20, 0], ['package-lock.json', 'modified', 40, 3]]
      .map(([p, status, added, removed]) => ({ path: p, status, added, removed, tier: p.endsWith('.json') ? 'skip' : 'deep' })),
  },
  blast_radius: {
    changed_symbols: [{ name: 'findUser' }],
    callers: [{ symbol: 'findUser', file: 'src/auth/session.ts', in_pr: false, test: false }, { symbol: 'findUser', file: 'src/admin/users.ts', in_pr: false, test: false }],
    routes: [{ route: 'GET /users/:id/orders' }], tests: [], cochange_missing: [{ file: 'src/db/users.ts', with: 'src/db/schema.sql' }],
  },
});

const repo = () => fs.mkdtempSync(path.join(os.tmpdir(), 'wrkr-learn-'));
const put = (root, file, text) => { fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true }); fs.writeFileSync(path.join(root, file), text); };
/** A run as the program makes it: what each finding is, then what the team said, asked of a reader that answers `held`; without one there is nobody to ask. */
async function runOf(root, raw, { held = null, failed = null, asked = [], check = 'review', at } = {}) {
  const findings = await exactly(root, findingsOf(check, raw));
  const said = await heldBefore({ root, findings, target: { head: 'WORKTREE' }, at, who: async () => (held ? { source: 'agent', env: { A: '1' } } : { source: 'none' }), ask: async (args, input, env) => { asked.push([args, JSON.parse(input), env]); return { code: 0, stdout: JSON.stringify({ held, failed, cost: { total_usd: 0.01 } }) }; } });
  return makeRun({ root, check, raw, failOn: 'high', findings, held: said });
}

test('walkthrough: the same overview, file lines and risk areas in the summary before the checks', () => {
  const w = walkthroughOf(report());
  assert.equal(w.overview, 'Adds a lookup of orders by user id. Serves the orders at GET /users/:id/orders.');
  assert.deepEqual(w.files.map((f) => [f.path, f.added, f.removed, f.change]), [
    ['src/db/users.ts', 12, 1, 'New join on orders, so one query returns a user\'s orders.'],
    ['src/db/orders.ts', 11, 0, 'Exports findOrdersByUser for the new route.'],
    ['src/routes/orders.ts', 20, 0, 'Serves the orders at GET /users/:id/orders.'],
    ['package-lock.json', 40, 3, 'Not reviewed: generated, vendored or a lockfile.'],
  ]);
  assert.deepEqual(w.risks, [
    '`findUser` changed and is called from 2 places outside this change, in `src/auth/session.ts`, `src/admin/users.ts`.',
    'Changed code serves a route: `GET /users/:id/orders`.',
    '`src/db/users.ts` usually changes together with `src/db/schema.sql`, which this change does not touch.',
    'No tests cover the changed code.',
  ]);
  assert.equal(walkthroughOf({ findings: [] }), null, 'an older engine: no walkthrough');
  assert.equal(overviewOf(['A.', 'B.', 'C.', 'D.', 'E.']), 'A. B. C. D.');
  assert.equal(overviewOf(['One. Two. Three. Four. Five.']), 'One. Two. Three. Four.');
  const r = report();
  const v1 = { schema: 'wrkr.report/v1', check: 'review', findings: [], details: { walkthrough: r.summary.walkthrough, files: r.summary.files, blast_radius: r.blast_radius } };
  assert.deepEqual(walkthroughOf(v1), w, 'the v1 envelope (details) gives the same walkthrough');
  const many = { ...w, files: Array.from({ length: 11 }, (_, i) => ({ path: `f${i}.js`, added: 1, removed: 0, change: 'x' })) };
  assert.match(walkthroughMarkdown(many).join('\n'), /<details><summary>11 files changed<\/summary>/, 'collapsed beyond 10 files');
  assert.doesNotMatch(walkthroughMarkdown(many, { html: false }).join('\n'), /<details>/, 'hosts without HTML get it open');

  const root = repo();
  const withAssessment = { ...report(), details: { assessment: { effort: 3, risk: 'medium', risk_reason: 'Touches checkout totals.', labels: ['feature', 'Bad Label!', 'breaking-change'] } } };
  const run = makeRun({ root, check: 'review', raw: withAssessment, failOn: 'high' });
  const md = surfaceSummary([run]);
  assert.match(md, /\*\*Review effort\*\* 3\/5 · \*\*Risk\*\* medium: Touches checkout totals\. · \*\*Labels\*\* `feature` `breaking-change`/);
  assert.ok(md.indexOf('### What this change does') < md.indexOf('| Check |'));
  assert.match(md, /\| `src\/routes\/orders\.ts` \(new\) \| \+20 −0 \| Serves the orders/);
  assert.match(md, /\*\*Risk areas\*\*/);
});

test('wrkr dismiss keeps the case with its code; the same finding stays dismissed, and one an AI finds the reason true of is held back by name', async () => {
  const root = repo(), title = '`user.email` may be null when the row is missing', reason = 'rows always exist: the FK is NOT NULL';
  put(root, 'src/db/users.ts', 'one\ntwo\nthree\nfour\nsend(user.email)\n');
  for (const f of ['orders', 'carts']) put(root, `src/db/${f}.ts`, 'send(it)\n'.repeat(9));
  const raw = report([finding('src/db/users.ts', 5, title, 'fp-users'), finding('src/db/orders.ts', 8, '`order.total` may be null when the row is missing', 'fp-orders'), finding('src/db/carts.ts', 8, title, 'fp-carts')]);
  saveRun(root, await runOf(root, raw));
  const { learning } = dismiss(root, 'review:fp-users', reason, { by: 'dev' });
  assert.deepEqual([learning.title, learning.file, learning.line, learning.why, learning.reason], [title, 'src/db/users.ts', 5, 'It breaks.', reason]);
  assert.match(learning.code, /^1 one\n[^]*\n5 send\(user\.email\)/);
  assert.deepEqual(readLearnings(root), [learning]);
  assert.match(fs.readFileSync(path.join(root, '.wrkr', '.gitignore'), 'utf8'), /^\*$[\s\S]*^!learnings\.json$/m, 'runs stay local, learnings get committed');

  assert.deepEqual(latestFindings(root).map((f) => [f.id, f.state, f.dismissed?.reason]), [['review:fp-users', 'dismissed', reason], ['review:fp-orders', 'open', undefined], ['review:fp-carts', 'open', undefined]]);

  const alone = await runOf(root, raw);
  assert.deepEqual([alone.summary.learned, alone.summary.findings, alone.summary.blocking], [1, 2, 2], 'nobody to ask: only the same finding in unchanged code');
  assert.deepEqual(alone.findings[0].learned, { id: learning.id, reason });

  const asked = [];
  const run = await runOf(root, raw, { asked, held: [{ n: 1, case: learning.id, holds: true, because: 'orders.user_id is NOT NULL too.', line: 'db/schema.sql:4' }] });
  assert.deepEqual(asked.map(([args, input, env]) => [args, input.findings.map((f) => f.id), input.cases, input.same, env]), [[['dismissed', '--path', root, '--head', 'WORKTREE'], ['review:fp-users', 'review:fp-orders', 'review:fp-carts'], [learning], { 0: learning.id }, { A: '1' }]], 'the same one is asked about too, and said to be that case');
  assert.deepEqual([run.summary.learned, run.summary.findings, run.summary.blocking, run.cost.usd], [2, 1, 1, 0.01]);
  assert.ok(!run.findings.find((f) => f.file === 'src/db/carts.ts').dismissed, 'the same words are no reason');
  const md = surfaceSummary([run]);
  assert.match(md, /Held back: what your team said[^]*\(src\/db\/orders\.ts:8\): "rows always exist: the FK is NOT NULL" holds here too\. orders\.user_id is NOT NULL too\. Shown by db\/schema\.sql:4\./);
  assert.match(md, /Dismissed before, found again in unchanged code[^]*may be null when the row is missing \(src\/db\/users\.ts:5\): "rows always exist: the FK is NOT NULL"/);

  const again = await runOf(root, raw, { held: [{ n: 0, case: learning.id, holds: false, because: 'The FK may be NULL since today.', line: 'db/schema.sql:4' }] });
  assert.deepEqual([again.summary.learned, again.summary.findings], [undefined, 3], 'what the reason rested on is gone');
  assert.match(surfaceSummary([again]), /shown again: the reason no longer holds[^]*users\.ts:5\): "rows always exist: the FK is NOT NULL" The FK may be NULL since today\. Shown by db\/schema\.sql:4\./);

  assert.equal(deleteLearning(root, '1').id, learning.id);
  assert.deepEqual(readLearnings(root), []);
  assert.equal((await runOf(root, raw)).summary.learned, undefined, 'raised again');
});

test('the same finding is the same thing found in the same code: changed code, another line like it and another break on the same route are others', async () => {
  const root = repo(), code = 'export function total(cart) {\n  const a = cart.sum;\n  const b = cart.sum;\n  return a + b;\n}\nexport const other = 1;\n';
  const at = (line) => report([finding('cart.js', line, 'The cart may be empty', 'fp-cart')]), same = async (raw, check) => (await runOf(root, raw, { check })).summary.learned ?? 0;
  put(root, 'cart.js', code);
  saveRun(root, await runOf(root, at(2)));
  dismiss(root, 'review:fp-cart', 'the page is not shown for an empty cart');
  assert.equal(await same(at(2)), 1);
  assert.equal(await same(at(3)), 0, 'the same words on another line of it');
  put(root, 'cart.js', `import x from 'x';\n${code.replace('other = 1', 'other = 2')}`);
  assert.equal(await same(at(3)), 1, 'only what stands around the function changed');
  put(root, 'cart.js', code.replace('return a + b', 'return a - b'));
  assert.equal(await same(at(2)), 0, 'the function changed');
  fs.unlinkSync(path.join(root, 'cart.js'));
  assert.equal(await same(at(2)), 0, 'nobody can say what is in it');

  const screen = (title, message) => ({ findings: [{ id: 'screen:/cart', severity: 'high', title, message }] });
  saveRun(root, await runOf(root, screen('/cart: a script was blocked', 'ads.js did not load'), { check: 'verify' }));
  dismiss(root, 'screen:/cart', 'the ad script is blocked on purpose');
  assert.equal(await same(screen('/cart: a script was blocked', 'ads.js did not load'), 'verify'), 1);
  assert.equal(await same(screen('/cart: the page is blank', 'it answered 500'), 'verify'), 0);
});

test('the same is what was measured too, whole, and a package is itself in any lock file; of two findings with one number each is asked by itself', async () => {
  const root = repo(), same = async (raw, check) => (await runOf(root, raw, { check })).summary.learned ?? 0;
  const contrast = (ratio) => ({ findings: [{ fingerprint: 'c1', rule: 'axe/color-contrast', kind: 'fail', level: 'AA', sc: ['1.4.3'], locator: 'p', occurrences: [{ page: '/', details: [`contrast ${ratio}:1`] }], evidence: { excerpt: '<p>' } }] });
  saveRun(root, await runOf(root, contrast(4.4), { check: 'accessibility' })); dismiss(root, 'c1', 'the brand colour');
  assert.deepEqual([await same(contrast(4.4), 'accessibility'), await same(contrast(1.1), 'accessibility')], [1, 0]);
  const agent = (last) => ({ app: 'http://a.example', site: [{ id: 'robots', status: 'fail', title: 'Robots', evidence: ['1', '2', '3', '4', '5', last] }] });
  saveRun(root, await runOf(root, agent('6'), { check: 'agent-readiness' })); dismiss(root, 'agent:robots', 'we want no robots');
  assert.deepEqual([await same(agent('6'), 'agent-readiness'), await same(agent('7'), 'agent-readiness')], [1, 0], 'also what no list shows');
  const lib = (version) => ({ findings: [{ id: `security:lib-${version}`, file: 'package-lock.json', line: 1, title: 'lib: broken', dependency: { ecosystem: 'npm', package: 'lib', version, advisory: 'GHSA-1' } }] });
  put(root, 'package-lock.json', '{}'); saveRun(root, await runOf(root, lib('1.0.0'), { check: 'security' })); dismiss(root, 'security:lib-1.0.0', 'only used to build');
  put(root, 'package-lock.json', '{ "other": 1 }');
  assert.deepEqual([await same(lib('1.0.0'), 'security'), await same(lib('1.0.1'), 'security')], [1, 0]);
  const named = await runOf(root, { findings: [{ ...lib('1.0.0').findings[0], dependency: { ...lib('1.0.0').findings[0].dependency, aliases: ['CVE-2024-1234'] } }] }, { check: 'security' });
  assert.deepEqual(named.findings[0].advisories, ['GHSA-1', 'CVE-2024-1234'], 'every id that security.ignore can name it by');
  // Whether we call what is broken in it is part of what it is; on which line is not.
  const used = (calls, more = {}) => { const { findings: [f] } = lib('1.0.0'); return { findings: [{ ...f, severity: 'high', dependency: { ...f.dependency, imported_by: ['server.js'], dev_only: false, call_sites: calls }, ...more }] }; };
  saveRun(root, await runOf(root, used([]), { check: 'security' })); dismiss(root, 'security:lib-1.0.0', 'nobody calls it');
  assert.deepEqual([await same(used([]), 'security'), await same(used(['server.js:10 (in GET /pay)']), 'security'), await same(used([], { severity: 'critical' }), 'security')], [1, 0, 0]);
  saveRun(root, await runOf(root, used(['server.js:10 (in GET /pay)']), { check: 'security' })); dismiss(root, 'security:lib-1.0.0', 'its input is ours');
  assert.deepEqual([await same(used(['server.js:12 (in GET /pay)']), 'security'), await same(used(['server.js:12 (in GET /pay)', 'server.js:30 (in GET /all)']), 'security')], [1, 0]);
  put(root, 'a.js', 'one()\ntwo()\n'); put(root, 'b.js', 'one()\ntwo()\nthree()\n');
  const [a, b] = [finding('a.js', 1, 'A', 'fp'), finding('b.js', 2, 'A', 'fp')];
  saveRun(root, await runOf(root, report([a]))); dismiss(root, 'review:fp', 'fine');
  assert.deepEqual((await runOf(root, report([b, a]))).findings.map((f) => !!f.dismissed), [false, true]);
});

test('the latest run is the one made last, even when no time passes in between', (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.UTC(2026, 0, 1) });
  const root = repo(), runs = [];
  for (let i = 0; i < 8; i++) runs.push(saveRun(root, makeRun({ root, check: 'review', raw: null, findings: [] })).id);
  assert.deepEqual(listRuns(root).map((r) => r.id), runs);
});

test('on a pull request in CI the learnings of the base count, never its own copy', async () => {
  const root = repo(), g = (...a) => assert.equal(spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.test', ...a], { cwd: root }).status, 0);
  put(root, 'a.js', 'one()\n');
  g('init', '-q'); g('add', '.'); g('commit', '-qm', 'base');
  const raw = report([finding('a.js', 1, 'A', 'fp-a')]);
  saveRun(root, await runOf(root, raw));
  dismiss(root, 'review:fp-a', 'fine');
  assert.deepEqual([(await runOf(root, raw)).summary.learned, (await runOf(root, raw, { at: 'HEAD' })).summary.learned], [1, undefined]);
  g('add', '-A'); g('commit', '-qm', 'merged');
  assert.equal((await runOf(root, raw, { at: 'HEAD' })).summary.learned, 1);
});

test('on a pull request in CI every command takes the rules from the base, whatever it is called: without the base none runs', () => {
  const root = repo(), cli = fileURLToPath(new URL('./wrkr.js', import.meta.url));
  assert.equal(spawnSync('git', ['init', '-q'], { cwd: root }).status, 0);
  for (const command of ['check', 'scan', 'agent', 'map', 'render', 'pr', 'verify', 'dismiss']) {
    const { WRKR_CONFIG_REF, ...env } = process.env, r = spawnSync(process.execPath, [cli, command], { cwd: root, encoding: 'utf8', env: { ...env, CI: 'true', GITHUB_BASE_REF: 'main' } });
    assert.deepEqual([command, r.status], [command, 2]);
    assert.match(r.stderr, /Cannot read \.wrkr\.yml from the base branch main/);
  }
});

test('list_findings says what the team had answered, and does not call a project clean that nobody looked at', async () => {
  const root = repo(), says = async (o = {}) => (await makeTools({ root, env: {}, log: () => {} }).find((t) => t.name === 'list_findings').run(o)).content[0].text;
  assert.match(await says(), /No check has run here yet/);
  put(root, 'a.js', 'one()\n'); saveRun(root, await runOf(root, report([finding('a.js', 1, 'A', 'fp')])));
  assert.match(await says(), /^1 finding/);
  dismiss(root, 'review:fp', 'fine');
  assert.match(await says(), /nothing new found; 1 finding your team already answered\.$/);
  assert.match(await says({ check: 'security' }), /security has not run here yet/);
});

test('when nobody can be asked, everything is shown and that is said; without learnings nobody is asked', async () => {
  const root = repo(), findings = findingsOf('review', report([finding('src/a.ts', 1, 'A', 'fp-a')])), never = async () => { throw new Error('asked'); };
  assert.deepEqual(await heldBefore({ root, findings, who: never, ask: never }), { by: new Map(), again: new Map() });
  fs.mkdirSync(path.join(root, '.wrkr'));
  // (as version 1 wrote it)
  fs.writeFileSync(path.join(root, LEARNINGS_FILE), JSON.stringify({ version: 1, learnings: [{ id: 'abcd1234', check: 'review', pattern: { title: 'A', path: 'src/**' }, reason: 'fine', fingerprint: 'review:other' }] }));
  assert.deepEqual(readLearnings(root).map((l) => [l.title, l.file, l.reason]), [['A', 'src/**', 'fine']]);
  for (const [who, ask, says] of [[async () => ({ source: 'none' }), never, /no AI to ask/], [async () => ({ source: 'key' }), async () => ({ code: 2, stdout: '', stderr: 'wrkr review: broken' }), /broken/]]) {
    const held = await heldBefore({ root, findings, target: null, who, ask }), run = makeRun({ root, check: 'review', raw: null, findings, held });
    assert.deepEqual([held.by, run.summary.findings], [new Map(), 1]);
    assert.match(run.summary.learned_unasked, says);
    assert.match(surfaceSummary([run]), /not settled \([^)]*\): what was dismissed before and is unchanged stays dismissed, everything else is shown/);
  }
});

test('postSurface: the walkthrough leads the one summary; a learned finding gets no inline comment', async () => {
  const root = repo();
  put(root, 'src/app.js', 'x\n'.repeat(9));
  const raw = report([finding('src/app.js', 3, 'Missing rate limit on this endpoint', 'fp-rate'), finding('src/app.js', 9, 'Order total can go negative on refund', 'fp-neg')]);
  saveRun(root, await runOf(root, raw));
  dismiss(root, 'review:fp-rate', 'the gateway rate-limits');
  const run = await runOf(root, raw);
  const state = prState({ baseSha: 'b'.repeat(40), headSha: 'a'.repeat(40), files: ['src/app.js'] });
  const mock = await startMock('github', state);
  try {
    const host = createHost({ kind: 'github', api: mock.url, repo: 'o/r', token: TOKEN });
    await postSurface([run], { pr: 7, config: { pr: { comments: 'inline', max_inline: 10, block_on: ['review'] } } }, { host, env: {}, log: () => {} });
    assert.equal(state.summaries.length, 1);
    assert.match(state.summaries[0].body, /### What this change does[\s\S]*\| Check \|/);
    assert.equal(state.inline.length, 1, 'only the open finding');
    assert.doesNotMatch(JSON.stringify(state.inline), /rate limit/);
  } finally { await mock.close(); }
});

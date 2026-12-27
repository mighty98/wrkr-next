// 5.6 acceptance: the one PR surface on every git host, against local mocks of each host's API.
// One status "the wrkr", one summary edited in place, inline comments capped at max_inline,
// never the same finding twice across pushes. No real host is contacted.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { startMock, prState, TOKEN } from './githost/mock-hosts.js';
import { createHost } from './githost/index.js';
import { postSurface, conclusion, inlineCandidates, inlineComment, replaced, surfaceSummary } from './pr-surface.js';
import { adviceLines, makeRun, noneFound, runLine, uncheckedLines } from './runs.js';

const HOSTS = {
  github: (url) => ({ kind: 'github', api: url, repo: 'o/r' }),
  gitlab: (url) => ({ kind: 'gitlab', api: `${url}/api/v4`, repo: 'g/r' }),
  bitbucket: (url) => ({ kind: 'bitbucket', api: `${url}/2.0`, repo: 'w/r' }),
  'bitbucket-server': (url) => ({ kind: 'bitbucket-server', server: url, repo: 'PRJ/r' }),
  'azure-devops': (url) => ({ kind: 'azure-devops', collection: `${url}/org`, repo: 'proj/repo', authType: 'basic' }),
  gitea: (url) => ({ kind: 'gitea', server: url, repo: 'o/r' }),
  forgejo: (url) => ({ kind: 'forgejo', server: url, repo: 'o/r' }),
};

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wrkr-surface-'));
const sev = ['high', 'medium', 'low', 'critical'];

function runs({ n = 14, offDiff = 2 } = {}) {
  const findings = [];
  for (let i = 0; i < n; i++) findings.push({ id: `r${i}`, file: i < offDiff ? 'other.js' : 'src/app.js', line: 10 + i, severity: sev[i % 4], title: `problem ${i}`, message: `why ${i}`, verified: true, ...(i === 3 ? { fix: { patch: '- a\n+ b' } } : {}) });
  return [
    makeRun({ root, check: 'review', raw: { findings }, failOn: 'high', ai: { source: 'agent', agent: 'claude', label: 'Claude Code (your plan)' } }),
    makeRun({ root, check: 'security', raw: { findings: [] }, failOn: 'high' }),
    makeRun({ root, check: 'accessibility', raw: null, status: 'skipped', note: 'no URL to check' }),
  ];
}

test('"the wrkr" status: failure on a blocking check, neutral when a gated check could not run, else success', () => {
  const rs = runs();
  assert.equal(conclusion(rs).conclusion, 'failure');
  assert.equal(conclusion(rs.slice(1)).conclusion, 'success', 'a skipped accessibility check is informational by default');
  assert.equal(conclusion(rs.slice(1), ['security', 'accessibility']).conclusion, 'neutral');
  const md = surfaceSummary(rs);
  assert.match(md, /## the wrkr/);
  assert.match(md, /\| Code review|\| Review/);
  assert.match(md, /Claude Code \(your plan\)/);
  assert.match(md, /not run: no URL to check/);
});

test('dependencies the security check could not look at are said, in the run line and on the pull request', () => {
  const unchecked = [
    { file: 'pnpm-lock.yaml', ecosystem: 'npm', reason: 'cannot be read: not valid YAML' },
    { file: 'package.json', ecosystem: 'npm', reason: 'no lock file', packages: ['ms', 'a'] },
    { file: 'web/package.json', ecosystem: 'npm', reason: 'no lock file', packages: ['a'] },
  ];
  const r = makeRun({ root, check: 'security', raw: { findings: [], details: { unchecked } }, failOn: 'high' });
  assert.deepEqual(uncheckedLines(r.details.unchecked), ['pnpm-lock.yaml: cannot be read: not valid YAML', 'package.json, web/package.json: no lock file (2 packages: a, ms)']);
  assert.match(runLine(r), /nothing found, some dependencies not checked/);
  assert.match(surfaceSummary([r]), /Dependencies not checked for known vulnerabilities[\s\S]*- pnpm-lock\.yaml: cannot be read/);
  const clean = makeRun({ root, check: 'security', raw: { findings: [], details: { unchecked: [] } }, failOn: 'high' });
  assert.equal(clean.details, undefined);
  assert.doesNotMatch(runLine(clean) + surfaceSummary([clean]), /not checked/);
});

test('what was found and could not be decided never ends as passed: the status is neutral and it stands near the top', () => {
  const run = (findings, more) => makeRun({ root, check: 'review', raw: { findings, details: { noted: [{ file: 'd.rb', reason: 'not asked here' }], undecided: [{ title: '`pay` is gone from a.rb but is still used at b.rb:4', why: 'far.rb could not be opened, and it can have what is missing here', file: 'a.rb', line: 2 }, { title: 'no line', why: 'x', file: 'c.rb' }] } }, failOn: 'high', ...more });
  const c = conclusion([run([])]), md = surfaceSummary([run([])]);
  assert.deepEqual([c.conclusion, c.why], ['neutral', 'Review: 2 possible problems could not be decided']);
  assert.match(md, /^## the wrkr\n\n\*\*Not everything could be decided\.\*\*[^\n]*\n\n\*\*Found, but not decided \(please look\)\*\*\n\n- `pay` is gone from a\.rb but is still used at b\.rb:4 \(a\.rb:2\)\. Not decided: far\.rb could not be opened/);
  assert.match(md, /- no line \(c\.rb\)\./);
  assert.match(md, /\| Review \| not decided \|/);
  assert.doesNotMatch(md, /passes|Nothing blocks/);
  assert.match(md, /What the review did not check there[^]*d\.rb: not asked here/);
  // the stored run says it in every sentence of its own, also when there was no AI, and beside a finding
  const plain = run([]), noAi = run([], { noAi: true }), both = run([{ id: 'review:1', severity: 'low', title: 'x', file: 'a.rb', line: 1 }]);
  assert.deepEqual([plain.result, plain.summary.undecided, plain.summary.headline], ['neutral', 2, 'nothing certain found, and 2 possible problems could not be decided']);
  assert.match(noAi.summary.headline, /^AI review not run[^]*, and 2 possible problems could not be decided$/);
  assert.match(both.summary.headline, /^1 finding, and 2 possible/);
  assert.match(runLine(plain), /nothing certain found, and 2 possible problems could not be decided$/);
  assert.match(runLine(both), /^Code review: 1 problem \(1 low\), and 2 possible/);
  assert.equal(noneFound({ learned: 1, undecided: 1, unproven: 'not everything ran' }), 'nothing new found; 1 finding your team already answered, and 1 possible problem could not be decided, but not everything ran');
  // a check that does not decide whether the change goes in says it, and the status stays
  assert.equal(conclusion([run([])], ['security']).conclusion, 'success');
  // what blocks still blocks
  assert.equal(conclusion([run([{ id: 'review:1', severity: 'high', title: 'x', file: 'a.rb', line: 1, kind: 'breaks' }])]).conclusion, 'failure');
});

test('what was held back is never "nothing found", and stands before the lists a long comment is cut in', () => {
  assert.deepEqual([noneFound(), noneFound({ learned: 2 }), noneFound({ learned: 1, unproven: 'not everything ran' })], ['nothing found', 'nothing new found; 2 findings your team already answered', 'nothing new found; 1 finding your team already answered, but not everything ran']);
  const findings = Array.from({ length: 100 }, (_, i) => ({ id: `review:${i}`, check: 'review', severity: 'high', title: `${i} ${'x'.repeat(900)}`, file: 'a.js', line: i + 1 })), held = { by: new Map([[findings[99], { id: 'l1', reason: 'the router checks it' }]]), again: new Map() };
  const md = surfaceSummary([makeRun({ root: root, check: 'review', raw: null, findings, held })]);
  assert.match(md, /the router checks it[^]*cut to fit/);
  const seen = makeRun({ root: '.', check: 'verify', raw: { exercised: { state: 'unseen' } }, findings: [findings[0]], held: { by: new Map([[findings[0], { id: 'l1', reason: 'r' }]]), again: new Map() } });
  assert.match(runLine(seen), /nothing new found; 1 finding your team already answered, but your change was not seen running/);
});

for (const kind of Object.keys(HOSTS)) {
  test(`one surface on ${kind}: one status, one summary, max 10 inline, no repeats`, async () => {
    const state = prState({ baseSha: 'b'.repeat(40), headSha: 'a'.repeat(40), files: ['src/app.js'] });
    const mock = await startMock(kind, state);
    try {
      const host = createHost({ ...HOSTS[kind](mock.url), token: TOKEN });
      const config = { pr: { comments: 'inline', max_inline: 10, block_on: ['review', 'security'] } };
      const r1 = await postSurface(runs(), { pr: 7, config }, { host, env: {}, log: () => {} });
      assert.deepEqual(state.authFail, []);
      assert.equal(r1.conclusion, 'failure');
      assert.equal(state.summaries.length, 1);
      assert.match(state.summaries[0].body, /the wrkr/);
      assert.equal(state.inline.length, 10, 'capped at max_inline; findings off the diff stay in the summary');
      assert.ok(state.inline.every((c) => JSON.stringify(c).includes('src/app.js')));
      assert.match(JSON.stringify(state.inline), /Review/);
      const st = state.statuses.at(-1);
      assert.match(String(st.name ?? st.key ?? ''), /the.wrkr/);
      assert.match(String(st.state), /^(failure|failed|FAILED)$/);

      // next push, same findings: summary edited in place, no inline comment posted twice
      const calls = state.calls.length;
      await postSurface(runs(), { pr: 7, config }, { host, env: {}, log: () => {} });
      assert.ok(state.calls.length > calls);
      assert.equal(state.summaries.length, 1, 'still one summary');
      assert.equal(state.inline.length, 10, 'no repeats');
    } finally { await mock.close(); }
  });
}

test('what the access reading was not sure of is not settled in the summary, never a problem or a comment on a line', () => {
  const ai = (confidence) => ({ ai: { verdict: 'true_positive', confidence } });
  const raw = { findings: [], details: { notes: ['access: 3 of 3 request handlers read'], questions: [
    { id: 'q1', rule: 'idor', title: "One user can reach another user's record", file: 'app/tasks.js', line: 7, message: 'the task is taken from any project', ...ai(80) },
    { id: 'q2', rule: 'access', title: 'Who may call this?', file: 'app/x.js', line: 1, message: 'nobody read it' }] , hardening: [{ id: 'h1', title: 'No USER in the image', file: 'Dockerfile', line: 1 }] } };
  const r = makeRun({ root, check: 'security', raw, failOn: 'high' });
  assert.equal(r.summary.findings, 0);
  assert.equal(conclusion([r]).conclusion, 'success');
  assert.deepEqual(r.details.questions.map((q) => q.id), ['q1'], 'a handler nobody read is not a question yet');
  assert.match(surfaceSummary([r]), /Not settled[\s\S]*One user can reach another user's record \(app\/tasks\.js:7\)/);
  assert.equal(inlineCandidates([r], { changed: new Set(['app/tasks.js']), max: 10 }).length, 0);
  assert.deepEqual(adviceLines(r.details.advice), ['No USER in the image (Dockerfile:1)']);
});

test('pr.comments: summary posts no inline comments; off posts only the status', async () => {
  const state = prState({ baseSha: 'b'.repeat(40), headSha: 'a'.repeat(40), files: ['src/app.js'] });
  const mock = await startMock('github', state);
  try {
    const host = createHost({ ...HOSTS.github(mock.url), token: TOKEN });
    await postSurface(runs(), { pr: 7, config: { pr: { comments: 'summary' } } }, { host, env: {}, log: () => {} });
    assert.equal(state.inline.length, 0);
    assert.equal(state.summaries.length, 1);
    assert.match(state.summaries[0].body, /14 more problems/);
    const s2 = prState({ baseSha: 'b'.repeat(40), headSha: 'a'.repeat(40), files: ['src/app.js'] });
    const m2 = await startMock('github', s2);
    try {
      await postSurface(runs(), { pr: 7, config: { pr: { comments: 'off' } } }, { host: createHost({ ...HOSTS.github(m2.url), token: TOKEN }), env: {}, log: () => {} });
      assert.equal(s2.summaries.length, 0);
      assert.equal(s2.statuses.length, 1);
    } finally { await m2.close(); }
  } finally { await mock.close(); }
});

test('outside a pull request build nothing is posted', async () => {
  const logs = [];
  const r = await postSurface(runs(), {}, { env: {}, remoteUrl: null, log: (m) => logs.push(m) });
  assert.equal(r.posted, false);
  assert.match(logs.join('\n'), /nothing posted/);
});

const PATCH = '--- a/src/app.js\n+++ b/src/app.js\n@@ -8,7 +8,7 @@\n a\n b\n-old one\n-old two\n+new\n c\n d\n e\n';
test('a fix becomes a suggestion a reviewer can apply, where the host has them', () => {
  assert.deepEqual(replaced(PATCH), { start: 10, end: 11, text: 'new' });
  assert.deepEqual(replaced('@@ -3,1 +3,0 @@\n-gone\n'), { start: 3, end: 3, text: '' });
  assert.deepEqual(replaced('@@ -3,3 +3,3 @@\n-a\n+b\n same\n-c\n+d\n'), { start: 3, end: 5, text: 'b\nsame\nd' });
  assert.equal(replaced('@@ -3,1 +3,2 @@\n a\n+b\n'), null, 'nothing to replace');
  assert.equal(replaced('@@ -1 +1 @@\n-a\n+b\n@@ -9 +9 @@\n-c\n+d\n'), null, 'two places');
  const f = { id: 'r1', check: 'review', file: 'src/app.js', line: 11, severity: 'high', title: 't', fix: { patch: PATCH } };
  const gh = inlineComment(f, { suggestion: 'github' });
  assert.deepEqual([gh.line, gh.startLine], [11, 10]);
  assert.match(gh.body, /Nobody has tested it yet:\n\n```suggestion\nnew\n```/); assert.doesNotMatch(gh.body, /```diff/);
  assert.match(inlineComment(f, { suggestion: 'gitlab' }).body, /```suggestion:-1\+0\nnew\n```/);
  assert.match(inlineComment(f, { suggestion: 'plain' }).body, /```diff/);
  assert.match(inlineComment({ ...f, line: 40 }, { suggestion: 'github' }).body, /```diff/, 'the finding is elsewhere');
  assert.match(inlineComment({ ...f, fix: { patch: '@@ -11 +11 @@\n-x\n+```\n' } }, { suggestion: 'github' }).body, /````suggestion\n```\n````/);
});

test('GitHub refuses a suggestion outside the changed lines: the comment still goes, without it', async () => {
  const http = await import('node:http'), got = [];
  const server = http.createServer((q, s) => { let b = ''; q.on('data', (d) => (b += d)).on('end', () => { const j = b ? JSON.parse(b) : {}; const bad = /reviews$/.test(q.url) || j.start_line; if (!bad) got.push(j); s.writeHead(bad ? 422 : 201, { 'content-type': 'application/json' }).end(bad ? '{"message":"line must be part of the diff"}' : '{"id":1}'); }); });
  await new Promise((ok) => server.listen(0, ok));
  try {
    const host = createHost({ kind: 'github', api: `http://localhost:${server.address().port}`, repo: 'o/r', token: TOKEN });
    const r = await host.postInline(7, { headSha: 'a' }, [inlineComment({ id: 'r1', check: 'review', file: 'src/app.js', line: 11, severity: 'high', title: 't', fix: { patch: PATCH } }, { suggestion: 'github' })], '');
    assert.deepEqual([r.posted, r.skipped, got.length, got[0].line], [1, 0, 1, 11]);
    assert.match(got[0].body, /```diff/);
  } finally { server.close(); }
});

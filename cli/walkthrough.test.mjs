// The walkthrough in the one PR summary and learning from dismissals (.wrkr/learnings.json), for the
// command line.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { startMock, prState, TOKEN } from './githost/mock-hosts.js';
import { createHost } from './githost/index.js';
import { postSurface, surfaceSummary } from './pr-surface.js';
import { makeRun, saveRun, dismiss, latestFindings } from './runs.js';
import { walkthroughOf, walkthroughMarkdown, overviewOf } from './walkthrough.js';
import { readLearnings, deleteLearning, matchLearning, learningFrom, globMatch, LEARNINGS_FILE } from './learnings.js';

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

test('wrkr dismiss learns a pattern in .wrkr/learnings.json; the next run skips findings like it in that folder, not elsewhere, and they do not block', () => {
  const root = repo();
  saveRun(root, makeRun({ root, check: 'review', raw: report([finding('src/db/users.ts', 5, '`user.email` may be null when the row is missing', 'fp-users')]), failOn: 'high' }));
  const id = latestFindings(root)[0].id;
  const { learning } = dismiss(root, id, 'rows always exist: the FK is NOT NULL', { by: 'dev' });
  assert.deepEqual(learning.pattern, { title: '`user.email` may be null when the row is missing', path: 'src/db/**' });
  const file = JSON.parse(fs.readFileSync(path.join(root, LEARNINGS_FILE), 'utf8'));
  assert.equal(file.version, 1);
  assert.equal(file.learnings[0].reason, 'rows always exist: the FK is NOT NULL');
  assert.match(fs.readFileSync(path.join(root, '.wrkr', '.gitignore'), 'utf8'), /^\*$[\s\S]*^!learnings\.json$/m, 'runs stay local, learnings get committed');

  const next = makeRun({ root, check: 'review', failOn: 'high', raw: report([
    finding('src/db/orders.ts', 8, '`order.total` may be null when the row is missing', 'fp-orders'),
    finding('src/api/users.ts', 8, '`user.email` may be null when the row is missing', 'fp-api'),
  ]) });
  assert.equal(next.summary.learned, 1);
  assert.equal(next.summary.findings, 1, 'only the open one counts');
  assert.equal(next.summary.blocking, 1, 'the learned high does not block');
  const skipped = next.findings.find((f) => f.file === 'src/db/orders.ts');
  assert.deepEqual(skipped.learned, { id: learning.id, reason: 'rows always exist: the FK is NOT NULL' });
  assert.ok(!next.findings.find((f) => f.file === 'src/api/users.ts').dismissed, 'another folder is not covered');
  assert.match(surfaceSummary([next]), /1 finding is skipped: it matches what this repository learned/);

  assert.equal(deleteLearning(root, '1').id, learning.id);
  assert.deepEqual(readLearnings(root), []);
  assert.equal(makeRun({ root, check: 'review', raw: report([finding('src/db/orders.ts', 8, '`order.total` may be null when the row is missing', 'fp-orders')]) }).summary.learned, undefined, 'raised again');
});

test('learning rules: security rule ids within a folder, vague titles never cover a folder, globs', () => {
  const secret = learningFrom({ check: 'security', id: 'security:a', title: 'AWS key committed', file: 'test/fixtures/keys.js', rule: 'secrets/aws-access-key' }, 'fixture');
  assert.ok(matchLearning({ check: 'security', id: 'security:b', title: 'Other', file: 'test/fixtures/x.js', rule: 'secrets/aws-access-key' }, [secret]));
  assert.equal(matchLearning({ check: 'security', id: 'security:b', title: 'Other', file: 'src/x.js', rule: 'secrets/aws-access-key' }, [secret]), null);
  const vague = learningFrom({ check: 'review', id: 'review:v', title: 'problem 3', file: 'src/app.js' }, 'fine');
  assert.equal(matchLearning({ check: 'review', id: 'review:w', title: 'problem 4', file: 'src/app.js' }, [vague]), null);
  assert.ok(matchLearning({ check: 'review', id: 'review:v', title: 'problem 3', file: 'src/app.js' }, [vague]), 'the same finding always matches');
  assert.ok(globMatch('src/**', 'src/a/b.js') && !globMatch('src/**', 'srcx/a.js'));
});

test('postSurface: the walkthrough leads the one summary; a learned finding gets no inline comment', async () => {
  const root = repo();
  fs.mkdirSync(path.join(root, '.wrkr'));
  fs.writeFileSync(path.join(root, LEARNINGS_FILE), JSON.stringify({ version: 1, learnings: [{ id: 'abcd1234', check: 'review', pattern: { title: 'Missing rate limit on the endpoint', path: 'src/**' }, reason: 'the gateway rate-limits' }] }));
  const run = makeRun({ root, check: 'review', failOn: 'high', raw: report([finding('src/app.js', 3, 'Missing rate limit on this endpoint', 'fp-rate'), finding('src/app.js', 9, 'Order total can go negative on refund', 'fp-neg')]) });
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

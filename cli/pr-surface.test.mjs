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
import { postSurface, conclusion, surfaceSummary } from './pr-surface.js';
import { makeRun } from './runs.js';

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

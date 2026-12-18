import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { makeRepo } from './helpers.js';
import { runGithub } from '../src/surface/github.js';

// A fake GitHub API that records requests and serves the PR + comments.
function fakeGitHub(pr, state) {
  const calls = [];
  globalThis.fetch = async (url, init = {}) => {
    const u = new URL(url);
    const body = init.body ? JSON.parse(init.body) : null;
    calls.push({ method: init.method, path: u.pathname, body });
    const json = (x, status = 200) => ({ ok: status < 300, status, text: async () => JSON.stringify(x) });
    if (u.pathname.endsWith(`/pulls/${pr.number}`) && init.method === 'GET') return json(pr);
    if (u.pathname.endsWith(`/issues/${pr.number}/comments`) && init.method === 'GET') return json(state.issueComments);
    if (u.pathname.endsWith(`/pulls/${pr.number}/comments`) && init.method === 'GET') return json(state.reviewComments);
    if (u.pathname.endsWith(`/issues/${pr.number}/comments`) && init.method === 'POST') { state.issueComments.push({ id: 99, body: body.body }); return json({ id: 99 }, 201); }
    if (u.pathname.includes('/issues/comments/') && init.method === 'PATCH') { state.issueComments[0].body = body.body; return json({}); }
    if (u.pathname.endsWith(`/pulls/${pr.number}/reviews`)) { for (const c of body.comments) state.reviewComments.push({ body: c.body }); return json({ id: 1 }, 200); }
    if (u.pathname.endsWith('/check-runs')) return json({ id: 2 }, 201);
    return json({ message: 'not found' }, 404);
  };
  return calls;
}

test('GitHub mode: inline review, one summary comment, check run, no re-post on the same commit', async () => {
  delete process.env.ANTHROPIC_API_KEY; delete process.env.ANTHROPIC_AUTH_TOKEN; delete process.env.WRKR_API_KEY;
  const root = makeRepo({ 'lib/a.py': 'def f():\n    return 1\n' }, { 'lib/a.py': 'from lib.b import missing_name\n\n\ndef f():\n    return 2\n', 'lib/b.py': 'X = 1\n' });
  const sha = (r) => execFileSync('git', ['rev-parse', r], { cwd: root, encoding: 'utf8' }).trim();
  const pr = { number: 7, title: 't', body: '', head: { sha: sha('feature') }, base: { sha: sha('main') } };
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wrkr-gh-'));
  const eventPath = path.join(tmp, 'event.json');
  fs.writeFileSync(eventPath, JSON.stringify({ pull_request: pr }));
  Object.assign(process.env, { GITHUB_TOKEN: 'test', GITHUB_REPOSITORY: 'o/r', GITHUB_EVENT_NAME: 'pull_request', GITHUB_EVENT_PATH: eventPath, GITHUB_API_URL: 'https://api.test' });
  const state = { issueComments: [], reviewComments: [] };
  const calls = fakeGitHub(pr, state);
  const out = path.join(tmp, 'r.json');
  const code = await runGithub({ repo: root, out, sarif: path.join(tmp, 'r.sarif'), failOn: 'high' });
  assert.equal(code, 1, 'high finding trips the gate');
  const review = calls.find((c) => c.path.endsWith('/reviews'));
  assert.ok(review, 'review posted');
  assert.equal(review.body.comments[0].path, 'lib/a.py');
  assert.equal(review.body.comments[0].side, 'RIGHT');
  assert.match(review.body.comments[0].body, /wrkr:fp=/);
  assert.equal(state.issueComments.length, 1);
  assert.match(state.issueComments[0].body, /wrkr-review:state/);
  assert.ok(calls.some((c) => c.path.endsWith('/check-runs') && c.body.conclusion === 'failure'));
  assert.ok(fs.existsSync(out));

  // second run on the same head: nothing new is posted
  const before = calls.length;
  await runGithub({ repo: root, out, sarif: path.join(tmp, 'r.sarif') });
  assert.ok(!calls.slice(before).some((c) => c.method === 'POST'), 'no posts on an already reviewed commit');
});

function commentEvent(tmp, body, extra = {}) {
  const eventPath = path.join(tmp, `event-${Math.random().toString(16).slice(2)}.json`);
  fs.writeFileSync(eventPath, JSON.stringify({ issue: { number: 7, pull_request: {} }, comment: { body, user: { login: 'dev', type: 'User' }, author_association: 'MEMBER', ...extra } }));
  process.env.GITHUB_EVENT_NAME = 'issue_comment';
  process.env.GITHUB_EVENT_PATH = eventPath;
}

test('GitHub mode: @wrkr <question> and @wrkr describe need people who can push; with no AI they say so instead of failing', async () => {
  for (const k of ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'WRKR_API_KEY', 'WRKR_AGENT', 'WRKR_AGENT_CMD']) delete process.env[k];
  const root = makeRepo({ 'lib/a.py': 'def f():\n    return 1\n' }, { 'lib/a.py': 'def f():\n    return 2\n' });
  const sha = (r) => execFileSync('git', ['rev-parse', r], { cwd: root, encoding: 'utf8' }).trim();
  const pr = { number: 7, title: 't', body: '', labels: [], head: { sha: sha('feature') }, base: { sha: sha('main') } };
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wrkr-gh-'));
  Object.assign(process.env, { GITHUB_TOKEN: 'test', GITHUB_REPOSITORY: 'o/r', GITHUB_API_URL: 'https://api.test' });
  const state = { issueComments: [], reviewComments: [] };
  const calls = fakeGitHub(pr, state);

  commentEvent(tmp, '@wrkr is f used anywhere else?', { author_association: 'NONE' });
  await runGithub({ repo: root });
  assert.equal(calls.filter((c) => c.method === 'POST').length, 0, 'a drive-by cannot spend the repository\'s AI');

  commentEvent(tmp, '@wrkr is f used anywhere else?');
  await runGithub({ repo: root });
  assert.match(state.issueComments.at(-1).body, /^@dev I can't answer: no AI is set up/);

  commentEvent(tmp, '@wrkr describe');
  await runGithub({ repo: root });
  assert.match(state.issueComments.at(-1).body, /I can't write the description: no AI is set up/);
  assert.equal(calls.filter((c) => c.method === 'PATCH' && c.path.endsWith('/pulls/7')).length, 0, 'the PR is untouched');
});

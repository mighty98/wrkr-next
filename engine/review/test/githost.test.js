// Every git-host adapter against a mock of that host's API (test/mock-hosts.js):
// read the PR and its diff, a full review run (line comments, one summary, status), a second run on a
// new commit (summary updated in place, nothing posted twice), suggestion rendering, webhook signatures.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { makeRepo } from './helpers.js';
import { startMock, prState, TOKEN } from './mock-hosts.js';
import { createHost, detectHost, parseRemote, verifyWebhook, parseWebhook, webhookHost } from '../src/githost/index.js';
import { reviewPullRequest, readState } from '../src/surface/pr.js';
import { commentBody } from '../src/report/output.js';
import { loadConfig } from '../src/config/config.js';

const HOSTS = {
  github: (url) => ({ kind: 'github', api: url, repo: 'o/r' }),
  gitlab: (url) => ({ kind: 'gitlab', api: `${url}/api/v4`, repo: 'g/r' }),
  bitbucket: (url) => ({ kind: 'bitbucket', api: `${url}/2.0`, repo: 'w/r' }),
  'bitbucket-server': (url) => ({ kind: 'bitbucket-server', server: url, repo: 'PRJ/r' }),
  'azure-devops': (url) => ({ kind: 'azure-devops', collection: `${url}/org`, repo: 'proj/repo', authType: 'basic' }),
  gitea: (url) => ({ kind: 'gitea', server: url, repo: 'o/r' }),
  forgejo: (url) => ({ kind: 'forgejo', server: url, repo: 'o/r' }),
};

const SUGGESTION = { github: /```suggestion\n/, gitlab: /```suggestion:-1\+0\n/, bitbucket: /\*Suggested fix\* \(replaces lines 4–5\)/, 'bitbucket-server': /```suggestion\n/, 'azure-devops': /```suggestion\n/, gitea: /\*Suggested fix\*/, forgejo: /\*Suggested fix\*/ };

function quiet(fn) {
  const logs = [];
  const orig = console.log;
  console.log = (...a) => logs.push(a.join(' '));
  return Promise.resolve().then(fn).finally(() => { console.log = orig; }).then((v) => ({ v, logs }));
}

for (const kind of Object.keys(HOSTS)) {
  test(`${kind}: read PR + diff, review, upsert summary, status, no duplicates on the next commit`, async () => {
    delete process.env.ANTHROPIC_API_KEY; delete process.env.ANTHROPIC_AUTH_TOKEN; delete process.env.WRKR_API_KEY; delete process.env.GITHUB_OUTPUT;
    const root = makeRepo({ 'lib/a.py': 'def f():\n    return 1\n' }, { 'lib/a.py': 'from lib.b import missing_name\n\n\ndef f():\n    return 2\n', 'lib/b.py': 'X = 1\n' });
    const g = (...a) => execFileSync('git', a, { cwd: root, encoding: 'utf8' }).trim();
    const state = prState({ baseSha: g('rev-parse', 'main'), headSha: g('rev-parse', 'feature'), files: ['lib/a.py', 'lib/b.py'], diff: g('diff', 'main', 'feature') + '\n' });
    const mock = await startMock(kind, state);
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), `wrkr-${kind}-`));
    const cwd = process.cwd();
    process.chdir(tmp);
    try {
      const host = createHost({ ...HOSTS[kind](mock.url), token: TOKEN });

      // read
      const pr = await host.getPr(7);
      assert.equal(pr.number, 7);
      assert.ok(state.pr.headSha.startsWith(pr.headSha), 'head sha');
      assert.ok(state.pr.baseSha.startsWith(pr.baseSha), 'base sha (merge base)');
      assert.deepEqual((await host.changedFiles(7)).map((f) => f.path).sort(), ['lib/a.py', 'lib/b.py']);
      const diff = await host.diff(7);
      if (kind === 'azure-devops') assert.equal(diff, null, 'Azure DevOps has no diff endpoint; git diffs');
      else assert.match(diff, /\+from lib\.b import missing_name/);

      // first run: high finding trips the gate
      const cfg = loadConfig(root);
      const { v: code, logs } = await quiet(() => reviewPullRequest(host, root, cfg, 7, { args: { failOn: 'high' } }));
      assert.equal(code, 1);
      assert.deepEqual(state.authFail, [], 'every call authenticated');
      assert.equal(state.summaries.length, 1, 'one summary');
      const st = readState(state.summaries[0].body);
      assert.equal(st.sha, state.pr.headSha);
      if (!host.flavor.html) assert.doesNotMatch(state.summaries[0].body, /<sub>|<details>|<!--/, 'no raw HTML where HTML shows as text');
      assert.ok(state.inline.length >= 1, 'line comment posted');
      const first = state.inline.find((c) => c.path === 'lib/a.py');
      assert.ok(first && first.line === 1, `comment on lib/a.py:1 (got ${JSON.stringify(state.inline.map((c) => [c.path, c.line]))})`);
      assert.match(first.body, /wrkr:fp=[0-9a-f]+/);
      assert.ok(state.statuses.length >= 1, 'status set');
      assert.match(String(state.statuses.at(-1).state), /^(failure|failed|FAILED|warning)$/i);
      if (kind.startsWith('bitbucket')) { assert.equal(state.reports.length, 1); assert.match(state.reports[0].result, /^FAIL/); assert.ok(state.annotations.length >= 1); }
      assert.ok(!logs.join('\n').includes(TOKEN), 'token never logged');

      // second run on a new commit: summary edited in place, old finding not posted again
      fs.appendFileSync(path.join(root, 'lib/a.py'), '\n\ndef g():\n    return 3\n');
      g('add', '-A'); g('commit', '-qm', 'more');
      state.pr.headSha = g('rev-parse', 'HEAD');
      const before = state.inline.length;
      await quiet(() => reviewPullRequest(host, root, cfg, 7, { args: {} }));
      assert.equal(state.summaries.length, 1, 'still one summary');
      assert.equal(readState(state.summaries[0].body).sha, state.pr.headSha, 'summary updated in place');
      const fps = state.inline.map((c) => /wrkr:fp=([0-9a-f]+)/.exec(c.body)?.[1]);
      assert.equal(new Set(fps).size, fps.length, 'no finding posted twice');
      assert.ok(state.inline.length >= before);

      // third run, same commit: nothing posted at all
      const posts = state.calls.filter((c) => c.method !== 'GET').length;
      await quiet(() => reviewPullRequest(host, root, cfg, 7, { args: {} }));
      assert.equal(state.calls.filter((c) => c.method !== 'GET').length, posts, 'already reviewed: no writes');

      // a suggested fix, in the host's own form
      const f = { severity: 'high', category: 'bug', status: 'checked', confidence: 0.9, title: 'Off by one', why: 'w', scenario: 's', id: 'R1', fingerprint: 'abc123', file: 'lib/a.py', line: 4, end_line: 5, suggestion: { start_line: 4, end_line: 5, replacement: '    return 0' } };
      const body = commentBody(f, { ...host.flavor, anchor: 5 });
      assert.match(body, SUGGESTION[kind]);
      state.inline.length = 0;
      const res = await quiet(() => host.postInline(7, { ...pr, headSha: state.pr.headSha, baseSha: state.pr.baseSha }, [{ path: 'lib/a.py', line: 5, startLine: 4, body }], 'x'));
      assert.equal(res.v.posted, 1);
      assert.equal(state.inline[0].line, 5);
      assert.match(state.inline[0].body, SUGGESTION[kind]);
    } finally {
      process.chdir(cwd);
      await mock.close();
    }
  });
}

// ---------------------------------------------------------------- webhooks
const SECRET = 'whsec-test';
const hmac = (body) => crypto.createHmac('sha256', SECRET).update(body).digest('hex');

const HOOKS = {
  github: () => { const p = { action: 'synchronize', pull_request: { number: 7, head: { sha: 'a'.repeat(40) }, base: { sha: 'b'.repeat(40) }, draft: false }, repository: { full_name: 'o/r' } }; const raw = JSON.stringify(p); return { raw, p, headers: { 'X-GitHub-Event': 'pull_request', 'X-Hub-Signature-256': `sha256=${hmac(raw)}` }, want: { action: 'updated', repo: 'o/r' } }; },
  gitea: () => { const p = { action: 'opened', pull_request: { number: 7, head: { sha: 'a'.repeat(40) }, merge_base: 'b'.repeat(40) }, repository: { full_name: 'o/r' } }; const raw = JSON.stringify(p); return { raw, p, headers: { 'X-Gitea-Event': 'pull_request', 'X-Gitea-Signature': hmac(raw) }, want: { action: 'opened', repo: 'o/r' } }; },
  forgejo: () => { const p = { action: 'synchronized', pull_request: { number: 7, head: { sha: 'a'.repeat(40) } }, repository: { full_name: 'o/r' } }; const raw = JSON.stringify(p); return { raw, p, headers: { 'X-Forgejo-Event': 'pull_request', 'X-Forgejo-Signature': hmac(raw) }, want: { action: 'updated', repo: 'o/r' } }; },
  gitlab: () => { const p = { object_kind: 'merge_request', project: { id: 3, path_with_namespace: 'g/r' }, object_attributes: { iid: 7, action: 'update', oldrev: 'c'.repeat(40), last_commit: { id: 'a'.repeat(40) } } }; return { raw: JSON.stringify(p), p, headers: { 'X-Gitlab-Event': 'Merge Request Hook', 'X-Gitlab-Token': SECRET }, want: { action: 'updated', repo: 'g/r' } }; },
  bitbucket: () => { const p = { pullrequest: { id: 7, source: { commit: { hash: 'aaaaaaaaaaaa' } }, destination: { commit: { hash: 'bbbbbbbbbbbb' } } }, repository: { full_name: 'w/r' } }; const raw = JSON.stringify(p); return { raw, p, headers: { 'X-Event-Key': 'pullrequest:created', 'X-Hub-Signature': `sha256=${hmac(raw)}` }, want: { action: 'opened', repo: 'w/r' } }; },
  'bitbucket-server': () => { const p = { pullRequest: { id: 7, fromRef: { latestCommit: 'a'.repeat(40) }, toRef: { latestCommit: 'b'.repeat(40), repository: { slug: 'r', project: { key: 'PRJ' } } } } }; const raw = JSON.stringify(p); return { raw, p, headers: { 'X-Event-Key': 'pr:from_ref_updated', 'X-Hub-Signature': `sha256=${hmac(raw)}` }, want: { action: 'updated', repo: 'PRJ/r' } }; },
  'azure-devops': () => { const p = { eventType: 'git.pullrequest.created', resource: { pullRequestId: 7, repository: { name: 'repo', project: { name: 'proj' } }, lastMergeSourceCommit: { commitId: 'a'.repeat(40) } } }; return { raw: JSON.stringify(p), p, headers: { Authorization: `Basic ${Buffer.from(`wrkr:${SECRET}`).toString('base64')}` }, want: { action: 'opened', repo: 'proj/repo' } }; },
};

for (const [kind, make] of Object.entries(HOOKS)) {
  test(`${kind}: webhook signature and event`, async () => {
    const { raw, p, headers, want } = make();
    if (kind !== 'azure-devops') assert.equal(webhookHost(headers), kind);
    assert.equal(await verifyWebhook(kind, headers, raw, SECRET), true, 'valid delivery accepted');
    assert.equal(await verifyWebhook(kind, headers, raw, 'wrong-secret'), false, 'wrong secret rejected');
    if (!['gitlab', 'azure-devops'].includes(kind)) assert.equal(await verifyWebhook(kind, headers, raw.replace('7', '8'), SECRET), false, 'tampered body rejected');
    assert.equal(await verifyWebhook(kind, {}, raw, SECRET), false, 'unsigned rejected');
    const ev = parseWebhook(kind, headers, p);
    assert.equal(ev.kind, 'pull_request');
    assert.equal(ev.number, 7);
    assert.equal(ev.action, want.action);
    assert.equal(ev.repo, want.repo);
    assert.ok(ev.headSha);
  });
}

// ---------------------------------------------------------------- detection
test('detect the host from CI variables', () => {
  const ev = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'wrkr-ev-')), 'e.json');
  fs.writeFileSync(ev, JSON.stringify({ pull_request: { number: 5 } }));
  const cases = [
    [{ GITHUB_ACTIONS: 'true', GITHUB_REPOSITORY: 'o/r', GITHUB_EVENT_PATH: ev, GITHUB_TOKEN: 't', GITHUB_API_URL: 'https://ghe.example.com/api/v3' }, { kind: 'github', repo: 'o/r', number: 5, api: 'https://ghe.example.com/api/v3' }],
    [{ GITHUB_ACTIONS: 'true', GITEA_ACTIONS: 'true', GITHUB_SERVER_URL: 'https://gitea.example.com', GITHUB_REPOSITORY: 'o/r', GITHUB_EVENT_PATH: ev, GITHUB_TOKEN: 't' }, { kind: 'gitea', server: 'https://gitea.example.com', number: 5 }],
    [{ GITHUB_ACTIONS: 'true', FORGEJO_ACTIONS: 'true', GITHUB_SERVER_URL: 'https://codeberg.org', GITHUB_REPOSITORY: 'o/r', GITHUB_EVENT_PATH: ev, FORGEJO_TOKEN: 't' }, { kind: 'forgejo', number: 5 }],
    [{ GITHUB_ACTIONS: 'true', WRKR_GIT_HOST: 'forgejo', GITHUB_SERVER_URL: 'https://forgejo.example.com', GITHUB_REPOSITORY: 'o/r', GITHUB_EVENT_PATH: ev, GITHUB_TOKEN: 't' }, { kind: 'forgejo', server: 'https://forgejo.example.com', number: 5 }],
    [{ GITLAB_CI: 'true', CI_API_V4_URL: 'https://gl.example.com/api/v4', CI_PROJECT_PATH: 'g/sub/r', CI_MERGE_REQUEST_IID: '9', GITLAB_TOKEN: 't' }, { kind: 'gitlab', api: 'https://gl.example.com/api/v4', repo: 'g/sub/r', number: 9 }],
    [{ BITBUCKET_BUILD_NUMBER: '3', BITBUCKET_REPO_FULL_NAME: 'w/r', BITBUCKET_PR_ID: '11', WRKR_GIT_TOKEN: 't' }, { kind: 'bitbucket', repo: 'w/r', number: 11 }],
    [{ TF_BUILD: 'True', SYSTEM_COLLECTIONURI: 'https://dev.azure.com/org/', SYSTEM_TEAMPROJECT: 'proj', BUILD_REPOSITORY_NAME: 'repo', SYSTEM_PULLREQUEST_PULLREQUESTID: '12', SYSTEM_ACCESSTOKEN: 't' }, { kind: 'azure-devops', repo: 'proj/repo', number: 12, authType: 'bearer' }],
    [{ WRKR_GIT_HOST: 'bitbucket-server', WRKR_GIT_URL: 'https://bb.example.com', WRKR_GIT_REPO: 'PRJ/r', WRKR_PR: '4', WRKR_GIT_TOKEN: 't' }, { kind: 'bitbucket-server', server: 'https://bb.example.com', repo: 'PRJ/r', number: 4 }],
  ];
  for (const [env, want] of cases) {
    const d = detectHost(env);
    for (const [k, v] of Object.entries(want)) assert.equal(d[k], v, `${JSON.stringify(env).slice(0, 60)}: ${k}`);
    assert.ok(d.token, 'token picked up');
  }
  assert.equal(detectHost({}), null);
});

test('detect the host from the git remote', () => {
  const cases = [
    ['git@github.com:o/r.git', 'github', 'o/r'],
    ['https://gitlab.com/g/sub/r.git', 'gitlab', 'g/sub/r'],
    ['https://gitlab.example.com/g/r', 'gitlab', 'g/r'],
    ['git@bitbucket.org:w/r.git', 'bitbucket', 'w/r'],
    ['https://bitbucket.example.com/scm/prj/r.git', 'bitbucket-server', 'PRJ/r'],
    ['ssh://git@git.example.com:7999/prj/r.git', 'bitbucket-server', 'PRJ/r'],
    ['https://dev.azure.com/org/proj/_git/repo', 'azure-devops', 'proj/repo'],
    ['git@ssh.dev.azure.com:v3/org/proj/repo', 'azure-devops', 'proj/repo'],
    ['https://tfs.example.com/tfs/DefaultCollection/proj/_git/repo', 'azure-devops', 'proj/repo'],
    ['https://codeberg.org/o/r.git', 'forgejo', 'o/r'],
    ['https://gitea.example.com/o/r.git', 'gitea', 'o/r'],
  ];
  for (const [url, kind, repo] of cases) {
    const r = parseRemote(url);
    assert.equal(r.kind, kind, url);
    assert.equal(r.repo, repo, url);
  }
  assert.equal(parseRemote('https://dev.azure.com/org/proj/_git/repo').collection, 'https://dev.azure.com/org');
  assert.equal(parseRemote('https://tfs.example.com/tfs/DefaultCollection/proj/_git/repo').collection, 'https://tfs.example.com/tfs/DefaultCollection');
  const d = detectHost({ WRKR_GIT_TOKEN: 't', WRKR_PR: '3' }, { remoteUrl: 'https://gitlab.example.com/g/r.git' });
  assert.equal(d.api, 'https://gitlab.example.com/api/v4');
  assert.equal(d.number, 3);
});

// `wrkr pr` on every git host, against a local mock of each host's API (cli/githost/mock-hosts.js),
// and which host, repository and token a run finds. No real host is contacted.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { startMock, prState, TOKEN } from './githost/mock-hosts.js';
import { createHost, detectHost, parseRemote } from './githost/index.js';
import { postToPr, prSummary, tripping } from './pr-post.js';

const HOSTS = {
  github: (url) => ({ kind: 'github', api: url, repo: 'o/r' }),
  gitlab: (url) => ({ kind: 'gitlab', api: `${url}/api/v4`, repo: 'g/r' }),
  bitbucket: (url) => ({ kind: 'bitbucket', api: `${url}/2.0`, repo: 'w/r' }),
  'bitbucket-server': (url) => ({ kind: 'bitbucket-server', server: url, repo: 'PRJ/r' }),
  'azure-devops': (url) => ({ kind: 'azure-devops', collection: `${url}/org`, repo: 'proj/repo', authType: 'basic' }),
  gitea: (url) => ({ kind: 'gitea', server: url, repo: 'o/r' }),
  forgejo: (url) => ({ kind: 'forgejo', server: url, repo: 'o/r' }),
};

function report({ fail = 2, review = 3, newFail = true } = {}) {
  const f = (i, kind, delta) => ({ fingerprint: `fp${i}`, rule: 'wrkr/image-no-alt', kind, delta, sc: ['1.1.1'], role: 'img', name: `logo ${i}`, evidence: { page: '/' } });
  const findings = [];
  for (let i = 0; i < fail; i++) findings.push(f(i, 'fail', newFail && i === 0 ? 'new' : 'persisting'));
  for (let i = 0; i < review; i++) findings.push(f(100 + i, 'review', 'persisting'));
  return { schema: 'wrkr/1', pages: [{ status: 'ok' }], findings, wcag: { '1.1.1': { handle: 'Non-text Content', level: 'A' } },
    summary: { fail, review, byCriterion: [{ sc: '1.1.1', fail, review }], delta: { previousRuns: 1, new: newFail ? 1 : 0, regressed: 0, fixed: 1, persisting: fail + review - 1 } } };
}

function reportDir(r) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wrkr-pr-'));
  fs.writeFileSync(path.join(dir, 'report.json'), JSON.stringify(r));
  return dir;
}

for (const kind of Object.keys(HOSTS)) {
  test(`wrkr pr on ${kind}: one summary updated in place, a "wrkr accessibility" status`, async () => {
    const state = prState({ baseSha: 'b'.repeat(40), headSha: 'a'.repeat(40), files: ['index.html'] });
    const mock = await startMock(kind, state);
    try {
      const host = createHost({ ...HOSTS[kind](mock.url), token: TOKEN });
      const logs = [];
      const code = await postToPr({ dir: reportDir(report()), failOn: 'fail', newOnly: true, pr: 7 }, { host, env: {}, log: (m) => logs.push(m) });
      assert.equal(code, 1, 'a new failure fails the check');
      assert.deepEqual(state.authFail, []);
      assert.equal(state.summaries.length, 1);
      assert.match(state.summaries[0].body, /## wrkr: accessibility/);
      assert.match(state.summaries[0].body, /2 failures, 3 to review/);
      assert.match(state.summaries[0].body, /image no alt: img "logo 0"/);
      if (!host.flavor.html) assert.doesNotMatch(state.summaries[0].body, /<details>|<sub>|<!--/);
      const st = state.statuses.at(-1);
      assert.match(String(st.name), /wrkr.accessibility/);
      assert.match(String(st.state), /^(failure|failed|FAILED)$/);
      assert.ok(!logs.join('\n').includes(TOKEN));

      // fixed on the next push: same comment, edited; the status passes (review items stay neutral)
      const code2 = await postToPr({ dir: reportDir(report({ fail: 0, review: 3, newFail: false })), failOn: 'fail', newOnly: true, pr: 7 }, { host, env: {}, log: () => {} });
      assert.equal(code2, 0);
      assert.equal(state.summaries.length, 1, 'still one summary');
      assert.match(state.summaries[0].body, /0 failures, 3 to review/);
      assert.match(String(state.statuses.at(-1).state), /^(success|SUCCESSFUL|succeeded|warning|neutral)$/);
    } finally { await mock.close(); }
  });
}

test('which findings trip fail-on', () => {
  const r = report();
  assert.equal(tripping(r, 'none').length, 0);
  assert.equal(tripping(r, 'fail').length, 2);
  assert.equal(tripping(r, 'fail', true).length, 1);
  assert.equal(tripping(r, 'review').length, 5);
  assert.ok(prSummary(r, { html: true }).length < 60000);
});

test('wrkr pr outside a pull request build posts nothing', async () => {
  const logs = [];
  const code = await postToPr({ dir: reportDir(report({ fail: 0 })) }, { env: {}, remoteUrl: null, log: (m) => logs.push(m) });
  assert.equal(code, 0);
  assert.match(logs.join('\n'), /no git host detected|nothing posted/);
});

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

test('run by hand, the token comes from that host\'s own variable; WRKR_GIT_TOKEN wins', () => {
  const at = (env, remoteUrl) => detectHost(env, { remoteUrl, pr: 12 });
  assert.deepEqual([at({ GITHUB_TOKEN: 'a' }, 'git@github.com:o/r.git').token, at({ GITHUB_TOKEN: 'a' }, 'git@github.com:o/r.git').number], ['a', 12]);
  assert.equal(at({ GH_TOKEN: 'b' }, 'https://github.com/o/r').token, 'b');
  assert.equal(at({ GITLAB_TOKEN: 'c', GITHUB_TOKEN: 'a' }, 'https://gitlab.com/g/r.git').token, 'c');
  assert.equal(at({ GITHUB_TOKEN: 'a' }, 'https://gitlab.com/g/r.git').token, undefined, 'a GitHub token never goes to another host');
  assert.equal(at({ GITHUB_TOKEN: 'a', WRKR_GIT_TOKEN: 'z' }, 'https://github.com/o/r').token, 'z');
});

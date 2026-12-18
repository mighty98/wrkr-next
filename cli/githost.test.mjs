// `wrkr pr` and `wrkr init` on every git host, against a local mock of each host's API
// (cli/githost/mock-hosts.js). No real host is contacted. The adapters themselves are tested in
// depth in the review package (review/test/githost.test.js); cli/githost is a copy of them.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { startMock, prState, TOKEN } from './githost/mock-hosts.js';
import { createHost, detectHost, verifyWebhook, parseWebhook } from './githost/index.js';
import { postToPr, prSummary, tripping } from './pr-post.js';
import { init, detect } from './start.js';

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

test('fail-on rules match the GitHub Action', () => {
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

test('wrkr init writes the CI file for the git host', () => {
  const cases = [
    ['https://github.com/o/r.git', '.github/workflows/wrkr.yml', /thewrkr\/wrkr@v1/],
    ['https://gitlab.example.com/g/r.git', '.gitlab/wrkr.yml', /merge_request_event[\s\S]*thewrkr check --post/],
    ['git@bitbucket.org:w/r.git', 'bitbucket-pipelines.yml', /pull-requests:[\s\S]*thewrkr check --post/],
    ['https://dev.azure.com/org/proj/_git/repo', 'azure-pipelines.wrkr.yml', /System\.AccessToken/],
    ['https://gitea.example.com/o/r.git', '.gitea/workflows/wrkr.yml', /WRKR_GIT_HOST: gitea/],
    ['https://codeberg.org/o/r.git', '.forgejo/workflows/wrkr.yml', /code\.forgejo\.org\/actions\/checkout/],
  ];
  for (const [remote, file, re] of cases) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wrkr-init-'));
    execFileSync('git', ['init', '-q'], { cwd: dir });
    execFileSync('git', ['remote', 'add', 'origin', remote], { cwd: dir });
    const r = init(dir, { facts: detect(dir, { env: {}, findBin: () => null }) });
    const want = path.join(dir, ...file.split('/'));
    assert.ok(r.written.includes(want), `${remote}: wrote ${file} (got ${r.written.join(', ')})`);
    assert.match(fs.readFileSync(want, 'utf8'), re);
  }
  // Bitbucket: an existing pipeline file is never overwritten
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wrkr-init-'));
  execFileSync('git', ['init', '-q'], { cwd: dir });
  execFileSync('git', ['remote', 'add', 'origin', 'git@bitbucket.org:w/r.git'], { cwd: dir });
  fs.writeFileSync(path.join(dir, 'bitbucket-pipelines.yml'), 'mine');
  const r = init(dir, { facts: detect(dir, { env: {}, findBin: () => null }) });
  assert.equal(fs.readFileSync(path.join(dir, 'bitbucket-pipelines.yml'), 'utf8'), 'mine');
  assert.ok(r.written.some((f) => f.endsWith(path.join('.wrkr', 'bitbucket-pipelines.yml'))));
  assert.match(r.next, /merge/);
});

test('host detection and webhooks (the shared layer)', async () => {
  assert.equal(detectHost({ GITLAB_CI: 'true', CI_PROJECT_PATH: 'g/r', CI_MERGE_REQUEST_IID: '3', GITLAB_TOKEN: 't' }).kind, 'gitlab');
  assert.equal(detectHost({ TF_BUILD: 'True', SYSTEM_COLLECTIONURI: 'https://dev.azure.com/o/', SYSTEM_TEAMPROJECT: 'p', BUILD_REPOSITORY_NAME: 'r' }).kind, 'azure-devops');
  const body = JSON.stringify({ action: 'opened', pull_request: { number: 4, head: { sha: 'a'.repeat(40) } }, repository: { full_name: 'o/r' } });
  const sig = crypto.createHmac('sha256', 's').update(body).digest('hex');
  assert.equal(await verifyWebhook('gitea', { 'X-Gitea-Signature': sig }, body, 's'), true);
  assert.equal(parseWebhook('gitea', { 'X-Gitea-Event': 'pull_request' }, JSON.parse(body)).number, 4);
});

test('ci/ templates are what `wrkr init` writes', async () => {
  const m = await import('./ci-templates.js');
  const root = path.join(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')), '..', 'ci');
  const read = (f) => fs.readFileSync(path.join(root, f), 'utf8').replace(/\r\n/g, '\n');
  assert.equal(read('gitlab-ci.yml'), m.gitlabCi());
  assert.equal(read('bitbucket-pipelines.yml'), m.bitbucketPipelines());
  assert.equal(read('azure-pipelines.yml'), m.azurePipelines());
  assert.equal(read('gitea-actions.yml'), m.giteaActions('gitea'));
  assert.equal(read('forgejo-actions.yml'), m.giteaActions('forgejo'));
});

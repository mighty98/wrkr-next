// 5.6 acceptance: the one Action (action.yml -> ci/run-wrkr.sh -> `wrkr check --post`) and the CI
// templates. End to end against local mocks of the git host API and of the wrkr Cloud: one status
// "the wrkr", one summary, inline comments within the cap, and `upload: true` puts the run in the
// org's history. No real host, no AI (review runs with --ai none).
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile, spawnSync } from 'node:child_process';
import { createServer } from 'node:http';
import { mkdtempSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parse } from 'yaml';
import { startMock, prState, TOKEN } from './githost/mock-hosts.js';
import { CI_FILES } from './ci-templates.js';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const tmp = (p) => mkdtempSync(join(tmpdir(), p));

test('action.yml: the one Action, with the upload input; every input it reads exists', () => {
  const text = readFileSync(join(ROOT, 'action.yml'), 'utf8');
  const a = parse(text);
  assert.equal(a.name, 'the wrkr');
  for (const k of ['checks', 'url', 'start', 'ai', 'api-key', 'upload', 'comment', 'fail', 'upload-sarif', 'github-token']) assert.ok(a.inputs[k], `input ${k}`);
  assert.equal(a.inputs.upload.default, 'false');
  for (const m of text.matchAll(/inputs\.([a-z-]+)/g)) assert.ok(a.inputs[m[1]], `inputs.${m[1]} is declared`);
  assert.match(JSON.stringify(a.runs.steps), /ci\/run-wrkr\.sh/);
  // The older accessibility action still works from its new place (it runs the accessibility CLI).
  const old = parse(readFileSync(join(ROOT, 'actions', 'accessibility', 'action.yml'), 'utf8'));
  assert.match(JSON.stringify(old.runs.steps), /action_path }}\/\.\.\/\.\.\/cli\/accessibility\.js/);
});

test('CI templates: ci/ equals what wrkr init writes; one job running wrkr check --post with the upload setting', () => {
  for (const [name, make] of Object.entries(CI_FILES)) {
    const text = make();
    assert.equal(readFileSync(join(ROOT, 'ci', name), 'utf8').replace(/\r\n/g, '\n'), text, `ci/${name} is current (npm run ci-templates)`);
    parse(text);
    assert.match(text, /npx -y thewrkr check --post --out wrkr-out/, name);
    assert.match(text, /WRKR_UPLOAD/, name);
    assert.doesNotMatch(text, /thewrkr pr wrkr-report|@thewrkr\/review pr/, `${name}: the separate jobs are gone`);
  }
});

function gitRepo() {
  const d = tmp('wrkr-action-');
  const g = (...a) => spawnSync('git', a, { cwd: d, encoding: 'utf8' });
  g('init', '-q', '-b', 'main');
  g('config', 'user.email', 't@example.test'); g('config', 'user.name', 't');
  writeFileSync(join(d, 'app.js'), 'export function add(a, b) {\n  return a + b;\n}\n');
  g('add', '.'); g('commit', '-qm', 'one');
  writeFileSync(join(d, 'app.js'), 'export function add(a, b) {\n  return a + b;\n}\n\nexport function query(db, name) {\n  return db.run(`select * from users where name = \'${name}\'`);\n}\n');
  writeFileSync(join(d, '.wrkr.yml'), 'version: 1\nsecurity:\n  enabled: false\naccessibility:\n  enabled: false\nagent_readiness:\n  enabled: false\nverify:\n  enabled: false\n');
  return d;
}

function fakeCloud() {
  const st = { uploads: new Map() };
  const server = createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      const send = (code, obj) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(obj)); };
      if (req.headers.authorization !== 'Bearer wrkr_ci_key') return send(401, { title: 'Unauthorized' });
      if (req.url === '/v1/uploads' && req.method === 'POST') { st.uploads.set(req.headers['idempotency-key'], JSON.parse(body)); return send(201, { id: 'up-1' }); }
      return send(404, { title: 'Not found' });
    });
  });
  return new Promise((ok) => server.listen(0, '127.0.0.1', () => ok({ st, url: `http://127.0.0.1:${server.address().port}`, close: () => new Promise((r) => { server.close(r); server.closeAllConnections(); }) })));
}

function runAction(cwd, env) {
  const base = { ...process.env };
  for (const k of Object.keys(base)) if (/^(GITHUB_|GITLAB|CI_|BITBUCKET_|SYSTEM_|TF_BUILD|GITEA|FORGEJO|WRKR_|ANTHROPIC|OPENAI)/.test(k)) delete base[k];
  const bash = process.platform === 'win32' ? join(spawnSync('git', ['--exec-path'], { encoding: 'utf8' }).stdout.trim(), '..', '..', '..', 'bin', 'bash.exe') : 'bash';
  return new Promise((ok) => execFile(bash, [join(ROOT, 'ci', 'run-wrkr.sh')], { cwd, env: { ...base, WRKR_NO_REGISTRY: '1', WRKR_TOKEN_STORE: 'file', WRKR_BIN: join(ROOT, 'cli', 'wrkr.js'), ...env }, timeout: 240000, windowsHide: true, maxBuffer: 32 << 20 },
    (err, stdout, stderr) => ok({ code: err ? (err.code ?? 1) : 0, stdout, stderr })));
}

test('the Action on a GitHub pull request: one check "the wrkr", one summary, inline within the cap, upload: true -> in the history', async () => {
  const repo = gitRepo();
  const state = prState({ baseSha: 'b'.repeat(40), headSha: 'a'.repeat(40), files: ['app.js'] });
  const gh = await startMock('github', state);
  const cloud = await fakeCloud();
  try {
    const event = join(repo, '..', `event-${Date.now()}.json`);
    writeFileSync(event, JSON.stringify({ pull_request: { number: 7 } }));
    const outputs = join(tmp('wrkr-gho-'), 'out.txt'); writeFileSync(outputs, '');
    const env = {
      GITHUB_ACTIONS: 'true', GITHUB_API_URL: gh.url, GITHUB_SERVER_URL: 'https://github.com', GITHUB_REPOSITORY: 'o/r', GITHUB_EVENT_PATH: event, GITHUB_TOKEN: TOKEN,
      GITHUB_OUTPUT: outputs, WRKR_CONFIG_DIR: tmp('wrkr-cfg-'),
      WRKR_AI_FLAG: 'none', WRKR_UPLOAD: 'true', WRKR_API_KEY: 'wrkr_ci_key', WRKR_API_URL: cloud.url, WRKR_COMMENT: 'true', WRKR_FAIL: 'true',
    };
    const r = await runAction(repo, env);
    assert.ok(r.code === 0 || r.code === 1, `exit ${r.code}\n${r.stderr}\n${r.stdout}`);
    assert.deepEqual(state.authFail, []);
    assert.equal(state.statuses.length, 1, r.stderr);
    assert.equal(state.statuses[0].name, 'the wrkr');
    assert.equal(state.summaries.length, 1);
    assert.match(state.summaries[0].body, /## the wrkr/);
    assert.ok(state.inline.length <= 10);
    assert.match(readFileSync(outputs, 'utf8'), /result=(success|failure|neutral)\nproblems=\d+/);
    const check = JSON.parse(readFileSync(join(repo, 'wrkr-out', 'wrkr-check.json'), 'utf8'));
    assert.deepEqual(check.runs.map((x) => x.check), ['review']);
    assert.ok(JSON.parse(readFileSync(join(repo, 'wrkr-out', 'wrkr.sarif'), 'utf8')).runs);
    assert.ok(cloud.st.uploads.has(check.runs[0].id), 'upload: true put the run in the history');
    assert.equal(cloud.st.uploads.get(check.runs[0].id).provenance.where, 'ci');
    assert.ok(!(r.stdout + r.stderr).includes(TOKEN) && !(r.stdout + r.stderr).includes('wrkr_ci_key'), 'no token printed');

    // Next push: still one check run per push, one summary, no repeated inline comments.
    const inline = state.inline.length;
    await runAction(repo, env);
    assert.equal(state.summaries.length, 1);
    assert.equal(state.inline.length, inline);
  } finally { await gh.close(); await cloud.close(); }
});

test('the GitLab template command on a merge request: one "the wrkr" status and one note; upload off by default', async () => {
  const repo = gitRepo();
  const state = prState({ baseSha: 'b'.repeat(40), headSha: 'a'.repeat(40), files: ['app.js'] });
  const gl = await startMock('gitlab', state);
  try {
    const r = await runAction(repo, {
      GITLAB_CI: 'true', CI_API_V4_URL: `${gl.url}/api/v4`, CI_PROJECT_PATH: 'g/r', CI_MERGE_REQUEST_IID: '7', GITLAB_TOKEN: TOKEN,
      WRKR_CONFIG_DIR: tmp('wrkr-cfg-'), WRKR_AI_FLAG: 'none',
    });
    assert.ok(r.code === 0 || r.code === 1, `exit ${r.code}\n${r.stderr}`);
    assert.deepEqual(state.authFail, []);
    assert.equal(state.statuses.length, 1, r.stderr);
    assert.equal(state.statuses[0].name, 'the wrkr');
    assert.equal(state.summaries.length, 1);
  } finally { await gl.close(); }
});

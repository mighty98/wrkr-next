// `--post`, end to end, against a local mock of GitHub's API: by hand (`wrkr review --pr 7 --post`) and
// in a person's own CI (`wrkr check --post`). One status "the wrkr", one summary, only the user's own
// token, sent only to the git host. No real host, no AI (--ai none).
//   node --test cli/post.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile, spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { startMock, prState, TOKEN } from './githost/mock-hosts.js';

const CLI = fileURLToPath(new URL('./wrkr.js', import.meta.url));
const tmp = (p) => mkdtempSync(join(tmpdir(), p));

// A repository with an origin that has pull request 7 (its head is on refs/pull/7/head).
function gitRepo() {
  const origin = tmp('wrkr-post-origin-');
  const d = tmp('wrkr-post-');
  const at = (cwd) => (...a) => { const r = spawnSync('git', a, { cwd, encoding: 'utf8' }); assert.equal(r.status, 0, `git ${a.join(' ')}: ${r.stderr}`); return r.stdout.trim(); };
  at(origin)('init', '-q', '--bare', '-b', 'main');
  const g = at(d);
  g('init', '-q', '-b', 'main');
  g('config', 'user.email', 't@example.test'); g('config', 'user.name', 't');
  writeFileSync(join(d, 'app.js'), 'export function add(a, b) {\n  return a + b;\n}\n');
  g('add', '.'); g('commit', '-qm', 'one');
  g('remote', 'add', 'origin', origin);
  g('push', '-q', 'origin', 'main');
  g('checkout', '-q', '-b', 'feature');
  writeFileSync(join(d, 'app.js'), 'export function add(a, b) {\n  return a - b;\n}\n');
  g('commit', '-qam', 'two');
  g('push', '-q', 'origin', 'HEAD:refs/pull/7/head');
  return { dir: d, base: g('rev-parse', 'main'), head: g('rev-parse', 'feature'), g };
}

function run(args, cwd, env) {
  const base = { ...process.env };
  for (const k of Object.keys(base)) if (/^(CI$|GITHUB_|GH_|GITLAB|CI_|BITBUCKET_|SYSTEM_|TF_BUILD|GITEA|FORGEJO|WRKR_|ANTHROPIC|OPENAI)/.test(k)) delete base[k];
  return new Promise((ok) => execFile(process.execPath, [CLI, ...args], { cwd, env: { ...base, WRKR_CONFIG_DIR: tmp('wrkr-cfg-'), ...env }, timeout: 240000, windowsHide: true, maxBuffer: 32 << 20 },
    (err, stdout, stderr) => ok({ code: err ? (err.code ?? 1) : 0, stdout, stderr })));
}

test('by hand: wrkr review --pr 7 --post puts one status and one summary on the pull request, with the token of the environment', async () => {
  const repo = gitRepo();
  repo.g('checkout', '-q', 'main');
  const state = prState({ baseSha: repo.base, headSha: repo.head, files: ['app.js'] });
  const gh = await startMock('github', state);
  try {
    const env = { WRKR_GIT_HOST: 'github', WRKR_GIT_URL: `${gh.url}/api/v3`, WRKR_GIT_REPO: 'o/r', GITHUB_TOKEN: TOKEN };
    const r = await run(['review', '--pr', '7', '--base', 'main', '--ai', 'none', '--post'], repo.dir, env);
    assert.equal(r.code, 0, `${r.stderr}\n${r.stdout}`);
    assert.deepEqual(state.authFail, []);
    assert.equal(state.statuses.length, 1, r.stderr);
    assert.equal(state.statuses[0].name, 'the wrkr');
    assert.equal(state.statuses[0].sha, repo.head);
    assert.equal(state.summaries.length, 1);
    assert.match(state.summaries[0].body, /## the wrkr/);
    assert.ok(!(r.stdout + r.stderr).includes(TOKEN), 'no token printed');
    assert.equal(repo.g('rev-parse', '--abbrev-ref', 'HEAD'), 'main', 'the checkout stays where it was');
    // Again: the same comment, edited.
    await run(['review', '--pr', '7', '--base', 'main', '--ai', 'none', '--post'], repo.dir, env);
    assert.equal(state.summaries.length, 1);
  } finally { await gh.close(); }
});

test('in a person\'s own CI: wrkr check --post finds the pull request itself; --out writes JSON and SARIF', async () => {
  const repo = gitRepo();
  writeFileSync(join(repo.dir, '.wrkr.yml'), 'version: 1\nsecurity:\n  enabled: false\naccessibility:\n  enabled: false\nagent_readiness:\n  enabled: false\nverify:\n  enabled: false\n');
  const state = prState({ baseSha: repo.base, headSha: repo.head, files: ['app.js'] });
  const gh = await startMock('github', state);
  try {
    const event = join(tmp('wrkr-event-'), 'event.json');
    writeFileSync(event, JSON.stringify({ pull_request: { number: 7 } }));
    const r = await run(['check', '--ai', 'none', '--post', '--out', 'wrkr-out'], repo.dir, {
      CI: 'true', GITHUB_ACTIONS: 'true', GITHUB_API_URL: gh.url, GITHUB_SERVER_URL: 'https://github.com', GITHUB_REPOSITORY: 'o/r', GITHUB_EVENT_PATH: event, GITHUB_TOKEN: TOKEN,
    });
    assert.equal(r.code, 2, `with no AI the review did not run: not a pass\n${r.stderr}`);
    assert.deepEqual(state.authFail, []);
    assert.equal(state.statuses.length, 1, r.stderr);
    assert.equal(state.summaries.length, 1);
    const check = JSON.parse(readFileSync(join(repo.dir, 'wrkr-out', 'wrkr-check.json'), 'utf8'));
    assert.deepEqual(check.runs.map((x) => [x.check, x.provenance.where]), [['review', 'ci']]);
    assert.ok(JSON.parse(readFileSync(join(repo.dir, 'wrkr-out', 'wrkr.sarif'), 'utf8')).runs);
  } finally { await gh.close(); }
});

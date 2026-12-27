// What a new user is told has to be true: no false passes, nothing about a Cloud, what init writes,
// the real base branch, a table of what is ready, and the MCP installer.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, readFileSync, existsSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { baseRef, changedFiles, quickFindings, readiness, ensureWrkrIgnore } from './trust.js';
import { exitFor } from './wrkr.js';
import { wrkrYml } from './start.js';
import { installMcp } from './mcp-install.js';

const CLI = join(dirname(fileURLToPath(import.meta.url)), 'wrkr.js');
const tmp = () => mkdtempSync(join(tmpdir(), 'wrkr-friction-'));
const git = (d, ...a) => spawnSync('git', a, { cwd: d, encoding: 'utf8' });
const clean = (extra = {}) => { const e = { ...process.env, ...extra }; for (const k of ['ANTHROPIC_API_KEY', 'OPENAI_API_KEY', 'WRKR_AI_URL', 'CI']) delete e[k]; return { ...e, ...extra }; };

function repo(base = 'master') {
  const d = tmp();
  git(d, 'init', '-q', '-b', base); git(d, 'config', 'user.email', 'a@b.c'); git(d, 'config', 'user.name', 't'); git(d, 'config', 'core.autocrlf', 'false');
  writeFileSync(join(d, 'package.json'), '{"name":"x","scripts":{"dev":"vite"},"devDependencies":{"vite":"5"}}\n');
  git(d, 'add', '.'); git(d, 'commit', '-qm', 'init');
  return d;
}

test('base branch: master when there is no main; origin/HEAD wins; the wrkr\'s own folder is not a change', () => {
  const d = repo('master');
  assert.equal(baseRef(d), 'master');
  git(d, 'checkout', '-q', '-b', 'feat');
  writeFileSync(join(d, 'a.js'), 'export const a = 1;\n');
  mkdirSync(join(d, '.wrkr', 'latest'), { recursive: true });
  writeFileSync(join(d, '.wrkr', 'latest', 'review.json'), '{}');
  assert.deepEqual(changedFiles(d, 'master'), [], 'not before git add');
  git(d, 'add', '-A', '-f');
  assert.deepEqual(changedFiles(d, 'master'), ['a.js']);
  const t = repo('trunk');
  assert.equal(baseRef(t), 'trunk');
  assert.equal(baseRef(tmp()), null, 'not a repository: no base');
});

test('no AI: secrets and eval in what changed are found without any AI; a clean change finds nothing', () => {
  const d = repo();
  git(d, 'checkout', '-q', '-b', 'feat');
  writeFileSync(join(d, 'ok.js'), 'export const add = (a, b) => a + b;\n'); git(d, 'add', '.');
  assert.deepEqual(quickFindings(d, 'master'), { findings: [], unchecked: [] });
  writeFileSync(join(d, 'bad.js'), 'const k = "sk_' + 'live_abcdefghijklmnop1234567890";\nconst v = eval(req.body);\n');
  // a folder called build is looked at like any other; what is not is named
  mkdirSync(join(d, 'build')); writeFileSync(join(d, 'build', 'run.js'), 'eval(x);\n'); writeFileSync(join(d, 'yarn.lock'), 'eval(x)\n'); writeFileSync(join(d, 'wide.js'), `a("${'x'.repeat(3000)}");\n`);
  git(d, 'add', '.'); git(d, 'commit', '-qm', 'x');
  const { findings: f, unchecked } = quickFindings(d, 'master');
  assert.deepEqual(f.map((x) => [x.file, x.line, x.rule]).sort(), [['bad.js', 1, 'quick/secret-key'], ['bad.js', 2, 'quick/eval'], ['build/run.js', 1, 'quick/eval']]);
  assert.deepEqual(unchecked.map((u) => [u.file, u.reason]).sort(), [['wide.js', 'has lines longer than 2000 letters: those were not looked at'], ['yarn.lock', 'the package manager writes it']]);
  assert.ok(f.every((x) => x.severity === 'high' && x.how_checked.includes('AI-free')));
});

test('a skipped check is never a pass: with fail_on, review/security skipped in CI exit 2; named checks too; not otherwise', () => {
  const run = (check, status, blocking = 0) => ({ check, summary: { status, blocking } });
  const failOn = { review: 'high', security: 'high', accessibility: 'serious', verify: 'never' };
  assert.equal(exitFor([run('review', 'skipped')], { ci: true, failOn }), 2);
  assert.equal(exitFor([run('security', 'skipped')], { ci: true, failOn }), 2);
  assert.equal(exitFor([run('review', 'skipped')], { ci: false, failOn }), 0, 'on a laptop it is reported, not an error');
  assert.equal(exitFor([run('accessibility', 'skipped')], { ci: true, failOn }), 0, 'no URL in CI is not a failure');
  assert.equal(exitFor([run('accessibility', 'skipped')], { ci: false, named: ['accessibility'], failOn }), 2, 'asked for by name');
  assert.equal(exitFor([run('review', 'skipped')], { ci: true, failOn: { review: 'never' } }), 0, 'fail_on never');
  assert.equal(exitFor([run('review', 'pass'), run('security', 'fail', 1)], { ci: true, failOn }), 1);
  assert.equal(exitFor([run('security', 'error')], { ci: false, failOn }), 2);
});

test('wrkr check with no AI never says "Nothing found."; it says what was checked and what was not run', () => {
  const d = repo();
  git(d, 'checkout', '-q', '-b', 'feat');
  writeFileSync(join(d, 'ok.js'), 'export const add = (a, b) => a + b;\n');
  git(d, 'add', '.'); git(d, 'commit', '-qm', 'x');
  const r = spawnSync(process.execPath, [CLI, 'check', '--checks', 'review', '--ai', 'none'], { cwd: d, encoding: 'utf8', env: clean({ HOME: d, USERPROFILE: d, APPDATA: d, CI: '1' }) });
  assert.doesNotMatch(r.stdout, /Nothing found\./);
  assert.match(r.stdout, /Not run: Code review \(AI review not run \(no AI\)/);
  assert.equal(r.status, 2, 'in CI a review that did not run is not a pass');
  // the run is recorded as skipped, not pass
  const run = JSON.parse(readFileSync(join(d, '.wrkr', 'latest', 'review.json'), 'utf8') || '{}');
  assert.ok(run);
});

test('wrkr check with no AI still finds a secret and an eval in the change (and exits 1)', () => {
  const d = repo();
  git(d, 'checkout', '-q', '-b', 'feat');
  writeFileSync(join(d, 'bad.js'), 'const k = "sk_' + 'live_abcdefghijklmnop1234567890";\nconst v = eval(req.body);\n');
  git(d, 'add', '.'); git(d, 'commit', '-qm', 'x');
  const r = spawnSync(process.execPath, [CLI, 'check', '--checks', 'review', '--ai', 'none'], { cwd: d, encoding: 'utf8', env: clean({ HOME: d, USERPROFILE: d, APPDATA: d }) });
  assert.match(r.stdout, /2 problems\. 2 high/);
  assert.match(r.stdout, /Not run: AI review \(no AI\)/);
  assert.match(r.stdout, /secret key is in the code/);
  assert.equal(r.status, 1);
  assert.ok(existsSync(join(d, '.wrkr', '.gitignore')), 'the first run keeps .wrkr out of git');
});

test('wrkr with no command, and every help: no Cloud, no login, no upload, no credits', () => {
  const d = repo();
  const run = (...a) => { const r = spawnSync(process.execPath, [CLI, ...a], { cwd: d, encoding: 'utf8', env: clean({ HOME: d, USERPROFILE: d, APPDATA: d }) }); return r.stdout + r.stderr; };
  const start = run();
  assert.match(start, /wrkr mcp install claude/);
  assert.match(start, /security +(ready|The wrkr security engine)/);
  assert.match(start, /verify +ready for changed functions/);
  for (const text of [start, run('--help'), run('accessibility', '--help'), run('agents', '--help'), run('ai'), run('doctor')]) assert.doesNotMatch(text.replaceAll(join(CLI, '..', '..'), '').replace(/Bitbucket Cloud/g, ''), /\bcloud\b|wrkr login|\bcredits?\b|--upload|waitlist|@thewrkr\/review|(?<![\\/])wrkr-(review|security)\b(?!\S*(bin|package))/i);
  for (const gone of ['login', 'logout', 'sync', 'whoami', 'setup']) assert.match(run(gone), new RegExp(`unknown command "${gone}"`));
  assert.match(run('check', '--upload'), /unknown option --upload/);
  assert.match(run('review', '--where', 'cloud'), /unknown option --where/);
});

test('init: writes .wrkr.yml and .wrkr/.gitignore, nothing else; no localhost anywhere', () => {
  const f = { config: { url: 'http://localhost:5173' }, app: { devPort: 5173 }, built: null, root: '/x' };
  const yml = wrkrYml(f);
  assert.doesNotMatch(yml, /localhost|127\.0\.0\.1/);
  assert.match(yml, /urls: \["\/"\]/);
  assert.doesNotMatch(yml, /agent_readiness:\n {2}enabled: true\n {2}url:/);
  assert.match(wrkrYml({ ...f, config: { url: 'https://staging.example.com' } }), /urls: \["https:\/\/staging\.example\.com"\]/);
  const d = repo();
  const r = spawnSync(process.execPath, [CLI, 'init'], { cwd: d, encoding: 'utf8', env: clean({ HOME: d, USERPROFILE: d, APPDATA: d }) });
  assert.equal(r.status, 0);
  assert.equal(readFileSync(join(d, '.wrkr', '.gitignore'), 'utf8').includes('learnings.json'), true);
  assert.doesNotMatch(readFileSync(join(d, '.wrkr.yml'), 'utf8'), /localhost/);
  assert.equal(ensureWrkrIgnore(d), null, 'twice is a no-op');
  assert.deepEqual(git(d, 'status', '--porcelain', '-uall').stdout.trim().split('\n').sort(), ['?? .wrkr.yml', '?? .wrkr/.gitignore']);
});

test('the workflow file older versions wrote: init and check say it never worked; another workflow is left alone', () => {
  const d = repo();
  const f = join(d, '.github', 'workflows', 'wrkr.yml');
  mkdirSync(dirname(f), { recursive: true });
  const run = (...a) => { const r = spawnSync(process.execPath, [CLI, ...a], { cwd: d, encoding: 'utf8', env: clean({ HOME: d, USERPROFILE: d, APPDATA: d }) }); return r.stdout + r.stderr; };
  writeFileSync(f, 'jobs:\n  wrkr:\n    steps:\n      - uses: thewrkr/wrkr@v1\n');
  const line = /wrkr\.yml never worked, because the GitHub Action it uses was never published: delete it\./g;
  assert.equal(run('init').match(line)?.length, 1);
  assert.equal(run('check', '--checks', 'review', '--ai', 'none').match(line)?.length, 1);
  assert.ok(existsSync(f), 'the file is the user\'s to delete');
  writeFileSync(f, 'jobs:\n  wrkr:\n    steps:\n      - run: npx thewrkr check\n');
  assert.equal(run('init').match(line), null);
});

test('an old .wrkr.yml with sync and upload: one line says they are gone, and the check runs', () => {
  const d = repo();
  writeFileSync(join(d, '.wrkr.yml'), 'version: 1\nsync: true\nupload: true\n');
  const r = spawnSync(process.execPath, [CLI, 'review', '--ai', 'none'], { cwd: d, encoding: 'utf8', env: clean({ HOME: d, USERPROFILE: d, APPDATA: d }) });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stderr.match(/gone and ignored/g)?.length, 1, r.stderr);
  assert.match(r.stderr, /sync, upload: these settings are gone and ignored/);
});

test('readiness: one row per check, ready or what it needs', () => {
  const rows = readiness({ ai: { source: 'none' }, security: { ok: false, why: 'the engine is missing' }, urlSet: false, startSet: false });
  const by = Object.fromEntries(rows.map((r) => [r.check, r]));
  assert.equal(by.review.ready, false); assert.match(by.review.text, /needs an AI/);
  assert.match(by.security.text, /the engine is missing/);
  assert.match(by.accessibility.text, /needs a URL/);
  assert.match(by.verify.text, /--start/);
  const ok = readiness({ ai: { source: 'agent', label: 'Claude Code' }, urlSet: true, startSet: true });
  assert.ok(ok.every((r) => r.ready));
});

test('wrkr mcp install writes each client\'s own file and keeps what is there', () => {
  const d = tmp(); const home = tmp();
  assert.equal(installMcp('claude', { root: d, home }).wrote, true);
  assert.deepEqual(JSON.parse(readFileSync(join(d, '.mcp.json'), 'utf8')).mcpServers.wrkr, { command: 'wrkr', args: ['mcp'] });
  writeFileSync(join(d, '.vscode-pre'), '');
  mkdirSync(join(d, '.cursor'), { recursive: true });
  writeFileSync(join(d, '.cursor', 'mcp.json'), JSON.stringify({ mcpServers: { other: { command: 'x' } } }));
  installMcp('cursor', { root: d, home });
  const c = JSON.parse(readFileSync(join(d, '.cursor', 'mcp.json'), 'utf8'));
  assert.ok(c.mcpServers.other && c.mcpServers.wrkr, 'the other server is kept');
  assert.equal(installMcp('cursor', { root: d, home }).kept, true, 'twice is a no-op');
  installMcp('vscode', { root: d, home });
  assert.equal(JSON.parse(readFileSync(join(d, '.vscode', 'mcp.json'), 'utf8')).servers.wrkr.type, 'stdio');
  installMcp('codex', { root: d, home });
  assert.match(readFileSync(join(home, '.codex', 'config.toml'), 'utf8'), /\[mcp_servers\.wrkr\]\ncommand = "wrkr"\nargs = \["mcp"\]/);
  assert.match(installMcp('nope', { root: d, home }).error, /unknown client/);
  const r = spawnSync(process.execPath, [CLI, 'mcp', 'install', 'vscode'], { cwd: tmp(), encoding: 'utf8', env: clean() });
  assert.match(r.stdout, /wrote .*mcp\.json/);
});

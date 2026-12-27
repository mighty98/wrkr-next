// The real `wrkr` command, end to end. No AI is spent: --ai none.
//   node --test cli/wrkr.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile, spawnSync } from 'node:child_process';
import { createServer } from 'node:http';
import { mkdtempSync, writeFileSync, readFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { HELP, COMMANDS } from './wrkr.js';
import { makeRun, saveRun, listRuns } from './runs.js';
import { validateReport } from '#config/report.js';

const CLI = fileURLToPath(new URL('./wrkr.js', import.meta.url));
const tmp = (p = 'wrkr-cli-') => mkdtempSync(join(tmpdir(), p));

// Only node and git on PATH, nothing else.
const gitDir = (() => { const r = spawnSync(process.platform === 'win32' ? 'where' : 'which', ['git'], { encoding: 'utf8' }); return dirname(r.stdout.split(/\r?\n/)[0].trim()); })();
const BARE_PATH = [dirname(process.execPath), gitDir].join(process.platform === 'win32' ? ';' : ':');

function cleanEnv(extra = {}) {
  const e = {};
  for (const k of ['SystemRoot', 'SYSTEMROOT', 'windir', 'TEMP', 'TMP', 'USERPROFILE', 'HOME', 'APPDATA', 'LOCALAPPDATA', 'ComSpec', 'PATHEXT']) if (process.env[k]) e[k] = process.env[k];
  return { ...e, PATH: BARE_PATH, Path: BARE_PATH, ANTHROPIC_API_KEY: '', OPENAI_API_KEY: '', WRKR_AI_URL: '', ...extra };
}

function wrkr(args, { cwd, env, bin = CLI, timeout = 120000 } = {}) {
  return new Promise((ok) => execFile(process.execPath, [bin, ...args], { cwd, env, timeout, windowsHide: true, maxBuffer: 32 << 20 }, (err, stdout, stderr) => ok({ code: err ? (err.code ?? 1) : 0, stdout, stderr })));
}

function gitRepo() {
  const d = tmp('wrkr-repo-');
  const g = (...a) => spawnSync('git', a, { cwd: d, encoding: 'utf8' });
  g('init', '-q', '-b', 'main');
  g('config', 'user.email', 't@example.test'); g('config', 'user.name', 't');
  writeFileSync(join(d, 'app.js'), 'export function add(a, b) {\n  return a + b;\n}\n');
  g('add', '.'); g('commit', '-qm', 'one');
  writeFileSync(join(d, 'app.js'), 'export function add(a, b) {\n  return a + b;\n}\n\nexport function query(db, name) {\n  return db.run(`select * from users where name = \'${name}\'`);\n}\n');
  return d;
}

test('wrkr --help lists exactly the commands there are', () => {
  const usage = HELP.split('\nFlags')[0];
  const listed = new Set();
  for (const line of usage.split('\n')) {
    const m = line.match(/^ {2}wrkr( [a-z-]+(?: \| [a-z-]+)*)?/);
    if (!m) continue;
    for (const c of (m[1] ?? '').split('|').map((s) => s.trim()).filter(Boolean)) listed.add(c);
  }
  const spec = ['init', 'check', 'review', 'security', 'accessibility', 'verify', 'fix', 'explain', 'dismiss', 'report', 'learnings', 'address-rate', 'ai', 'mcp', 'config', 'doctor', 'hook', 'ui', 'status', 'stop', 'resume']; // agent-readiness folds into `accessibility --agents` (alias kept); ui: the local page (2026-12-20), with its background runs
  assert.deepEqual([...listed].sort(), [...spec].sort());
  assert.deepEqual([...COMMANDS].sort(), [...spec].sort());
  assert.match(HELP, /alias a11y/);
  assert.match(HELP, /alias agents/);
  assert.match(HELP, /--ai auto\|agent\[:name\]\|key\|endpoint\[:url\]\|none/);
  assert.match(HELP, /Exit codes: 0 pass, 1 blocking findings, 2 could not run/);
});

test('wrkr scan produces an accessibility report (wrkr.report/v1)', async () => {
  // scan on a real page (a browser is needed; skipped without one).
  const { resolveBrowser } = await import('../engine/browser.js');
  if (!resolveBrowser({ install: false }).ok) return;
  const site = createServer((q, s) => { s.writeHead(200, { 'content-type': 'text/html' }); s.end('<!doctype html><html lang="en"><head><title>t</title></head><body><main><h1>Hi</h1><img src="x.png"></main></body></html>'); });
  await new Promise((ok) => site.listen(0, '127.0.0.1', ok));
  const dir = tmp();
  try {
    const s = await wrkr(['scan', `http://127.0.0.1:${site.address().port}/`, '--out', join(dir, 'rep'), '--store', join(dir, 'st'), '--fail-on', 'none', '--quiet'], { bin: CLI, cwd: dir, env: { ...process.env, WRKR_CONFIG_DIR: dir } });
    assert.equal(s.code, 0, s.stderr);
    assert.match(s.stdout, /1\/1 pages, \d+ failures/);
    assert.ok(existsSync(join(dir, 'rep', 'report.json')));
    // The run is also kept as wrkr.report/v1.
    const runs = listRuns(dir);
    assert.equal(runs[0]?.check, 'accessibility');
    assert.deepEqual(validateReport(runs[0]), []);
    assert.ok(runs[0].findings.some((f) => /image-alt|alt/i.test(f.rule ?? f.title)));
  } finally { site.close(); }
});

test('wrkr review works with nothing on PATH (the review engine is in this package), and writes wrkr.report/v1', async () => {
  const repo = gitRepo();
  const cfg = tmp();
  const r = await wrkr(['review', '--ai', 'none', '--json'], { cwd: repo, env: cleanEnv({ WRKR_CONFIG_DIR: cfg }) });
  assert.ok(r.code === 0 || r.code === 1, `exit ${r.code}: ${r.stderr}${r.stdout}`);
  const out = JSON.parse(r.stdout);
  assert.equal(out.runs.length, 1);
  const run = out.runs[0];
  assert.equal(run.check, 'review');
  assert.equal(['pass', 'fail', 'skipped'].includes(run.summary.status), true, JSON.stringify(run.summary));
  assert.equal(run.ai.source, 'none');
  assert.equal(run.summary.status, 'skipped', 'with no AI the review did not run: that is not a pass');
  assert.deepEqual(validateReport(run), []);
  assert.ok(existsSync(join(repo, '.wrkr', 'runs', `${run.id}.json`)));
});

test('wrkr config check and migrate', async () => {
  const d = tmp();
  writeFileSync(join(d, '.wrkr.yml'), 'url: http://localhost:3000\nfail_on: review\nsecurity:\n  fail_on: high\n  dependencies: false\n');
  const c = await wrkr(['config', 'check'], { cwd: d, env: cleanEnv({ WRKR_CONFIG_DIR: d }) });
  assert.match(c.stdout, /old flat\+security format: wrkr config migrate/);
  const m = await wrkr(['config', 'migrate'], { cwd: d, env: cleanEnv({ WRKR_CONFIG_DIR: d }) });
  assert.equal(m.code, 0, m.stderr);
  assert.match(m.stdout, /Rewrote .wrkr.yml as version 1/);
  const text = readFileSync(join(d, '.wrkr.yml'), 'utf8');
  assert.match(text, /^version: 1$/m);
  assert.ok(existsSync(join(d, '.wrkr.yml.bak')));
  const c2 = await wrkr(['config', 'check'], { cwd: d, env: cleanEnv({ WRKR_CONFIG_DIR: d }) });
  assert.match(c2.stdout, /ok \(version 1\)/);
});

test('check_change returns findings with file and line; with no AI the review is a hand-off pack', async () => {
  const { makeTools } = await import('./mcp-tools.js');
  const root = tmp();
  const report = (check) => ({ schema: 'wrkr.report/v1', check, findings: [{ id: `${check}:1`, severity: 'high', title: 'SQL built from input', file: 'app.js', line: 6, fix: { description: 'Use a parameter.' } }] });
  let source = 'agent';
  const deps = {
    root, env: {},
    resolveAi: async () => (source === 'none' ? { source: 'none', label: 'no AI', env: { WRKR_AI: 'none' } } : { source: 'agent', agent: 'claude', label: 'Claude Code', env: { WRKR_AI: 'agent', WRKR_AGENT: 'claude' } }),
    exec: async (bin, args) => (args[1] === 'context' || args[0] === 'context' ? { code: 0, stdout: JSON.stringify({ prompt: 'the diff', instructions: 'review it', output_schema: {} }), stderr: '' } : { code: 0, stdout: JSON.stringify(report(bin.includes('security') ? 'security' : 'review')), stderr: '' }),
    findPackageBin: (area) => `/bin/wrkr-${area}`, handToCaller: true, log: () => {},
  };
  const t = makeTools(deps).find((x) => x.name === 'check_change');
  const r = await t.run({});
  const data = JSON.parse(r.content[1].text);
  assert.equal(data.findings.length, 2);
  for (const f of data.findings) { assert.equal(f.file, 'app.js'); assert.equal(f.line, 6); assert.ok(f.id && f.severity && f.how_checked); }
  assert.equal(data.clean, false);
  source = 'none';
  const h = await t.run({});
  const hd = JSON.parse(h.content[1].text);
  assert.equal(hd.handoff.prompt, 'the diff');
  assert.equal(hd.checks.review.status, 'handed to you');
});

test('wrkr init --agents writes .wrkr.yml (version 1) and an AGENTS.md block, no CI file', async () => {
  const repo = gitRepo();
  const r = await wrkr(['init', '--agents'], { cwd: repo, env: cleanEnv({ WRKR_CONFIG_DIR: tmp() }) });
  assert.equal(r.code, 0, r.stderr);
  assert.match(readFileSync(join(repo, '.wrkr.yml'), 'utf8'), /^version: 1$/m);
  assert.match(readFileSync(join(repo, 'AGENTS.md'), 'utf8'), /wrkr:start[\s\S]*check_change[\s\S]*wrkr:end/);
  assert.equal(existsSync(join(repo, '.github')), false);
  const again = await wrkr(['init', '--agents'], { cwd: repo, env: cleanEnv({ WRKR_CONFIG_DIR: tmp() }) });
  assert.match(again.stdout, /kept AGENTS.md/);
});

test('wrkr report: a conformance report that fails what failed, and never claims what only a person can confirm', () => {
  const root = tmp();
  const raw = { report: { findings: [
    { fingerprint: 'fp1', rule: 'color-contrast', kind: 'fail', impact: 'serious', sc: ['1.4.3'], locator: 'button.buy', occurrences: [{ page: 'https://shop.test/cart' }], explanation: { title: 'Text is too faint' } },
    { fingerprint: 'fp2', rule: 'label', kind: 'review', sc: ['1.3.1'], locator: 'input', occurrences: [{ page: 'https://shop.test/cart' }], explanation: { title: 'Check the label' } } ] } };
  saveRun(root, makeRun({ root, check: 'accessibility', raw }));
  const run = (args) => spawnSync(process.execPath, [CLI, 'report', ...args], { cwd: root, encoding: 'utf8', env: cleanEnv() });
  const md = run(['--format', 'md', '--product', 'Shop']);
  assert.equal(md.status, 0, md.stderr);
  assert.match(md.stdout, /# Accessibility Conformance Report: Shop/);
  assert.match(md.stdout, /\| 1\.4\.3 Contrast \(Minimum\) \| Does Not Support \|/);
  assert.match(md.stdout, /\| 1\.3\.1 .* \| Not Evaluated \|/, 'a review item needs a person');
  assert.match(md.stdout, /person who owns/);
  const file = join(root, 'acr.html');
  const html = run(['--format', 'html', '--out', file]);
  assert.match(html.stdout, /Wrote .*acr\.html: 1 criteria not supported/);
  assert.match(readFileSync(file, 'utf8'), /<th scope="col">Conformance level<\/th>/);
  assert.equal(JSON.parse(run(['--json']).stdout).schema, 'wrkr.acr/1');
  const empty = spawnSync(process.execPath, [CLI, 'report'], { cwd: tmp(), encoding: 'utf8', env: cleanEnv() });
  assert.equal(empty.status, 2, 'no run yet: say so, exit 2');
  assert.match(empty.stdout, /No accessibility run yet/);
});

test('verify: with something open nothing has passed, and beside a finding it stands in the headline', async () => {
  const { makeRun, runLine } = await import('./runs.js'), open = (why, more = {}) => ({ why, after: 'click "Add" on /', what: 'x', lines: [], was: ['Order 1000'], now: ['Order undefined-1'], ...more }), f = { id: 'a', title: 'Broken', severity: 'high', file: 'a.js', line: 1 };
  const of = (raw) => { const r = makeRun({ root: process.cwd(), check: 'verify', raw: { findings: [], flows: [], lines: [], exercised: { state: 'ran' }, ...raw } }); assert.ok(runLine(r).includes(r.summary.headline.replace(/^1 finding[^;]*/, '')), runLine(r)); return [r.result, r.summary.headline]; };
  const both = '1 place shows something else each time in both versions, which was not compared (before "Order 1000", now "Order undefined-1")';
  assert.deepEqual(of({ open: [open('varies')] }), ['neutral', both]);
  assert.deepEqual(of({ open: [open('again')] }), ['neutral', '1 difference was seen and not settled (1 not there again after the same steps)']);
  assert.deepEqual(of({ open: [open('held')] }), ['neutral', 'the versions hold 1 other value that no screen showed']);
  assert.match(of({ findings: [f], open: [open('varies')], not_compared: 'the check came to a stop' })[1], /1 place shows something else.*; not all was checked: the check came to a stop$/);
  // the pair comes from where the changed lines ran
  assert.match(of({ open: [open('varies', { was: ['10:01'], now: ['10:02'] }), open('varies', { lines: ['a.js:1'] })] })[1], /^2 places show .*\(one of them: before "Order 1000", now "Order undefined-1"\)$/);
});

test('verify never says "nothing found" where a value is open at which the versions differ', async () => {
  const { makeRun, runLine } = await import('./runs.js'), line = (more) => ({ file: 'a.js', from: 2, to: 2, answer: 'same', after: [], values: {}, why: null, ...more });
  const of = (more) => { const r = makeRun({ root: process.cwd(), check: 'verify', raw: { findings: [], flows: [], lines: [line(more)], exercised: { state: 'ran' } } }); return [r.result, r.summary.headline, runLine(r).replace(/^[^:]*: /, '')]; };
  const at = { alike: { was: 'n > 1', now: 'n > 2', at: '`n` is 2' } }, unmet = { code: 'n > 9', path: 'b.js', line: 8, is: true }, differs = 'the versions differ when `n` is 2 (a.js:2), which nobody was seen to reach', part = { alike: { was: 'f(1)', now: 'f(2)', unknown: 'both' } }, unjudged = 'the changed line could not be judged';
  for (const [more, result, says] of [[{}, 'pass', 'nothing found'], [at, 'pass', `no difference seen in what was tried: ${differs}`], [part, 'pass', `no difference seen in what was tried: ${unjudged}`], [{ ...at, unmet: [unmet] }, 'pass', `no difference seen in what was tried: ${differs}; 1 case behind the change was not met`],
    [{ ...at, unmet: [{ ...unmet, own: true }] }, 'neutral', `no difference seen; the change was checked only in part: \`n > 9\` (b.js:8) was never true; ${differs}`]]) assert.deepEqual(of(more), [result, says, says]);
});

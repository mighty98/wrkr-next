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
  const { makeRun, runLine } = await import('./runs.js'), { conclusion } = await import('./pr-surface.js'), f = { id: 'a', title: 'Broken', severity: 'high', file: 'a.js', line: 1 };
  const of = (raw) => { const r = makeRun({ root: process.cwd(), check: 'verify', raw: { findings: [], flows: [], exercised: { state: 'ran' }, ...raw } }); assert.ok(runLine(r).includes(r.summary.headline.replace(/^1 finding[^;]*/, '')), runLine(r)); return [r.result, r.summary.headline, conclusion([r]).conclusion, r.details?.open?.length ?? 0]; };
  assert.deepEqual(of({}), ['pass', 'nothing found', 'success', 0]);
  // what anybody has entered, whatever its reason is called; each reason once, with the first things it is said of
  const limit = 'not tried: the check stopped at its limit of 300 steps', calls = { what: 'total()', why: 'it fails on every input outside the app' };
  assert.deepEqual(of({ open: ['a', 'b', 'c', 'd', 'e'].map((what) => ({ what, why: limit })).concat(calls, calls) }), ['neutral', `no finding; open: ${limit}: a, b, c and 2 more; ${calls.why}: total()`, 'neutral', 6]);
  assert.deepEqual(of({ findings: [f], open: [calls] }).slice(0, 2), ['neutral', `1 finding; open: ${calls.why}: total()`]);
  // what makes all of it worth nothing stands in the place of "nothing found", and beside a finding with what is open
  assert.deepEqual(of({ open: [calls], not_compared: 'the app did not come up here' }).slice(0, 2), ['neutral', `nothing found, but the app did not come up here; open: ${calls.why}: total()`]);
  assert.equal(of({ findings: [f], open: [calls], not_compared: 'the check came to a stop' })[1], `1 finding; open: the check came to a stop; ${calls.why}: total()`);
  // Something small was found, or something that blocks, by this check or another: what is open stands beside it, everywhere.
  const { leftOf } = await import('./runs.js'), { surfaceSummary } = await import('./pr-surface.js'), { describeJob } = await import('./jobs.js');
  const run = (check, raw) => makeRun({ root: process.cwd(), check, failOn: 'high', raw: { findings: [], ...raw } }), never = 'your change was never run by this check', part = { open: [calls], flows: [], exercised: { state: 'ran' } }, bare = { flows: [], exercised: { state: 'not run' } };
  for (const severity of ['low', 'medium', 'high']) for (const [rs, said] of [[[run('verify', { ...part, findings: [{ ...f, severity }] })], calls.why], [[run('review', { findings: [{ ...f, severity }] }), run('verify', part)], calls.why], [[run('review', { findings: [{ ...f, severity }] }), run('verify', bare)], never]]) {
    const c = conclusion(rs, ['review', 'verify']);
    assert.equal(c.conclusion, severity === 'high' ? 'failure' : 'neutral'); assert.ok(c.why.includes(said), c.why);
    assert.ok(surfaceSummary(rs).includes(said)); assert.ok(surfaceSummary(rs).includes('not all checked'));
    assert.ok(leftOf(rs).open.includes(said) && !leftOf(rs).unproven); assert.ok(rs.some((r) => r.result !== 'pass' && runLine(r).includes(said)));
  }
  assert.ok(conclusion([makeRun({ root: process.cwd(), check: 'review', raw: null, status: 'skipped', note: 'no AI' }), run('verify', bare)]).why.includes(never));
  assert.ok(describeJob({ label: 'check', state: 'done', elapsed: 1, now: {}, counts: {}, checks: [{ name: 'Test & verify', state: 'done', findings: 1, gap: `Open: ${calls.why}` }] }).includes(`1 problem; open: ${calls.why}`));
  assert.deepEqual(of({ meant: [{}] }).slice(0, 2), ['pass', 'no finding; the AI holds 1 difference for what the change was made for']);
});

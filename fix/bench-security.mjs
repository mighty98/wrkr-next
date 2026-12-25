// Measure security fixes under the gates (COMPETITOR-METHODS.md section 7, item 7): a fix counts
// only when the re-scan shows the finding gone, no new findings appear, the tests are unchanged or
// better and the build is green (fix/code.js fixOne).
//
//   node fix/bench-security.mjs --python <BenchmarkPython checkout> [--limit N]
//   node fix/bench-security.mjs --cves fix/bench/cves.json --cache <dir> [--allow-download]
//   options: --agent claude (default; the patch over ACP, no API) | --ai key, --out <dir>,
//            --security-bin <wrkr-security>
//
// BenchmarkPython: the held-out half is the odd-numbered test cases (the engine was tuned on the
// even half). Every finding the engine reports in a held-out case is one fix to make, in a small
// repository with that case alone plus the app and its helpers (no other cases).
// CVE fix commits: the vulnerable parent is scanned; findings in the files the upstream fix changed
// are fixed; the fix is compared with upstream's: does it touch the same place, and do the tests the
// upstream fix added or changed pass on our version (when they can run here).
//
// Numbers: proven / findings, and regressions (patches the gates rejected for a new finding, worse
// tests or a red build: what would have shipped without them). Results: <out>/results.json, RESULTS.md.
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import '../engine/env.js';
import { copyRepo, removeCopy } from './copy.js';
import { fixOne, modelFor, findingsOf, LABEL } from './code.js';
import { outcome } from './suite.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const arg = (k, d) => { const i = process.argv.indexOf(`--${k}`); return i > 0 ? process.argv[i + 1] : d; };
const flag = (k) => process.argv.includes(`--${k}`);
const out = path.resolve(arg('out', path.join(here, '..', 'out', 'bench-security')));
const secBin = arg('security-bin', process.env.WRKR_SECURITY_BIN);
const limit = Number(arg('limit', 0)) || Infinity;
fs.mkdirSync(out, { recursive: true });
const log = (s) => process.stderr.write(`${s}\n`);

function sh(cmd, args, cwd, timeoutMs = 20 * 60_000) {
  const r = spawnSync(cmd, args, { cwd, encoding: 'utf8', windowsHide: true, maxBuffer: 512 * 1024 * 1024, timeout: timeoutMs });
  return { code: r.status, stdout: r.stdout ?? '', stderr: r.stderr ?? '' };
}

async function scanDir(dir) {
  if (!secBin) return { error: 'no security engine: pass --security-bin or set WRKR_SECURITY_BIN' };
  let r = sh(secBin, ['--json', '--path', dir], dir);
  if (r.code !== 0 && r.code !== 1 || !r.stdout.trim()) r = sh(secBin, ['--json', '--path', dir], dir); // once more (a scan can die under memory pressure)
  try { return { findings: findingsOf({ check: 'security', ...JSON.parse(r.stdout) }).map((x) => x.finding) }; } catch { return { error: `scan failed (exit ${r.code}): ${r.stderr.slice(-400)}` }; }
}

const ai = arg('ai', null) ? { source: arg('ai'), label: arg('ai') } : { source: 'agent', agent: arg('agent', 'claude') };
const merging = flag('merge');
const detectOnly = flag('detect-only'); // CVE commits: scan the parents, no fixes
const model = merging || detectOnly ? null : await modelFor(ai, { cwd: out, log });
if (!merging && !detectOnly && !model) { log('no model'); process.exit(2); }
// What the model cost (0 over ACP: the plan pays); --max-usd stops before going past, --ledger appends each case.
const spentNow = () => (model?.cost?.() ?? 0);
const maxUsd = Number(arg('max-usd', Infinity));
const ledgerFile = arg('ledger', null);
const results = { started: new Date().toISOString(), ai: model?.label ?? arg('ai-label', 'Claude Code over ACP'), python: null, cves: null };

// --merge: the summary of the shard files already in <out>, no runs.
if (merging) {
  const rows = fs.readdirSync(out).filter((f) => /^python-rows\..*\.json$/.test(f)).flatMap((f) => JSON.parse(fs.readFileSync(path.join(out, f), 'utf8')));
  if (rows.length) results.python = { run: rows.length, total: tally(rows), truePositives: tally(rows.filter((r) => r.expected?.vulnerable)), falsePositives: tally(rows.filter((r) => r.expected && !r.expected.vulnerable)), byRule: Object.fromEntries([...new Set(rows.flatMap((r) => r.rules ?? []))].map((rule) => [rule, tally(rows.filter((r) => r.rules?.includes(rule)))])) };
  const cf = path.join(out, 'cve-rows.json');
  if (fs.existsSync(cf)) { const cr = JSON.parse(fs.readFileSync(cf, 'utf8')); const fr = cr.flatMap((r) => r.findings); results.cves = { commits: cr.filter((r) => r.counted).length, detected: cr.filter((r) => r.status === 'detected').length, total: tally(fr), samePlace: fr.filter((f) => f.label === LABEL.proven && f.samePlace).length, upstreamTestsPass: fr.filter((f) => f.upstreamTests === 'pass').length, rows: cr }; }
}

function tally(rows) {
  // Counted per finding (a case's fix covers all its findings); fixes = model answers, per case.
  // (A fix our own code fell over is no suggestion: it is said, and not counted.)
  const all = rows; rows = rows.filter((r) => !/^error: /.test(r.why ?? ''));
  const t = { fixes: rows.length, fell: all.length - rows.length, withTests: rows.filter((r) => (r.steps ?? []).some((x) => /^tests: (unchanged or better|worse)$/.test(x))).length, findings: 0, proven: 0, unproven: 0, suggestion: 0, regressions: { newFinding: 0, testsWorse: 0, buildRed: 0, stillFires: 0 }, seconds: 0 };
  for (const r of rows) {
    const n = r.findings ?? 1;
    t.findings += n;
    t.seconds += r.s ?? 0;
    if (r.label === LABEL.proven) t.proven += n; else if (r.label === LABEL.unproven) t.unproven += n; else t.suggestion += n;
    for (const w of r.rejected ?? []) {
      if (/new finding/.test(w)) t.regressions.newFinding++;
      else if (/tests got worse/.test(w)) t.regressions.testsWorse++;
      else if (/build|typecheck|syntax error/.test(w)) t.regressions.buildRed++;
      else if (/still reports/.test(w)) t.regressions.stillFires++;
    }
  }
  t.provenRate = t.findings ? Math.round((t.proven / t.findings) * 1000) / 10 : null;
  return t;
}

// Every proof the gates rejected along the way (attempt 1 feedback, the final why).
function rejectedOf(fx, seen) {
  const r = [];
  for (const line of seen) if (/^ {2}not proven: /.test(line)) r.push(line.replace(/^ {2}not proven: /, ''));
  if (fx.label !== LABEL.proven && fx.why) r.push(String(fx.why).split('\n')[0]);
  return [...new Set(r)];
}

async function fixFinding(root, finding) {
  const seen = [];
  const t0 = Date.now();
  let fx;
  try { fx = await fixOne({ root, area: 'security', finding, model, scan: scanDir, log: (s) => { seen.push(s); log(s); } }); } catch (e) { fx = { label: LABEL.suggestion, why: `error: ${e.message}`, steps: [] }; }
  return { id: finding.id, rule: finding.rule, file: finding.file, line: finding.line, label: fx.label, why: fx.why ?? null, steps: (fx.steps ?? []).map((s) => `${s.name}: ${s.result}`), rejected: rejectedOf(fx, seen), attempts: fx.attempts ?? null, diff: fx.diff ?? '', changed: fx.changed, s: Math.round((Date.now() - t0) / 1000) };
}

// ---------------------------------------------------------------- BenchmarkPython held-out half

const caseNo = (f) => Number(/BenchmarkTest(\d{4,6})/.exec(f)?.[1] ?? NaN);

function expectedResults(dir) {
  const csv = fs.readdirSync(dir).find((f) => /^expectedresults.*\.csv$/i.test(f));
  const m = new Map();
  if (!csv) return m;
  for (const line of fs.readFileSync(path.join(dir, csv), 'utf8').split(/\r?\n/)) {
    const c = line.split(',').map((x) => x.trim());
    if (!/^BenchmarkTest\d+/.test(c[0] ?? '')) continue;
    m.set(caseNo(c[0]), { category: c[1], vulnerable: /^true$/i.test(c[2]), cwe: c[3] });
  }
  return m;
}

if (arg('python') && !merging) {
  const bench = path.resolve(arg('python'));
  const expected = expectedResults(bench);
  log(`BenchmarkPython at ${bench}: ${expected.size} expected results`);
  // The whole benchmark is scanned once; shards share it (--scan-file).
  const scanFile = arg('scan-file', null);
  let scan;
  if (scanFile && fs.existsSync(scanFile)) scan = { findings: findingsOf({ check: 'security', ...JSON.parse(fs.readFileSync(scanFile, 'utf8')) }).map((x) => x.finding) };
  else {
    scan = await scanDir(bench);
    if (scan.error) { log(scan.error); process.exit(2); }
    if (scanFile) fs.writeFileSync(scanFile, JSON.stringify({ findings: scan.findings }));
  }
  const held = scan.findings.filter((f) => f.file && Number.isFinite(caseNo(f.file)) && caseNo(f.file) % 2 === 1);
  // One fix per case: all its findings together (each must be gone). --shard k/n runs every n-th case.
  const byCase = new Map();
  for (const f of held) { const n = caseNo(f.file); if (!byCase.has(n)) byCase.set(n, []); byCase.get(n).push(f); }
  const [k, nShards] = String(arg('shard', '0/1')).split('/').map(Number);
  const cases = [...byCase.keys()].sort((x, y) => x - y).filter((_, i) => i % nShards === k);
  log(`${scan.findings.length} findings in all; ${held.length} in ${byCase.size} held-out (odd) cases; this shard: ${cases.length} cases`);
  const rowsFile = path.join(out, `python-rows.${k}of${nShards}.json`);
  const done = fs.existsSync(rowsFile) ? JSON.parse(fs.readFileSync(rowsFile, 'utf8')).filter((r) => !/^error: /.test(r.why ?? '')) : [];
  // A small repository per case: the app and helpers, and this case's file only.
  const caseFiles = new Set(scan.findings.map((f) => f.file).filter((f) => Number.isFinite(caseNo(f))));
  const all = copyRepo(bench);
  for (const f of all.files) if (Number.isFinite(caseNo(f))) fs.rmSync(path.join(all.dir, f), { force: true });
  // Not code under test: the dependency check of requirements.txt alone made each scan 20 s instead of 8.
  for (const d of ['requirements.txt', 'results', 'data', 'scripts']) fs.rmSync(path.join(all.dir, d), { recursive: true, force: true });
  const rows = [...done];
  for (const n of cases.slice(0, limit)) {
    if (done.some((r) => r.case === n)) continue;
    if (spentNow() >= maxUsd) { log(`stopping: $${spentNow().toFixed(2)} spent, --max-usd ${maxUsd}`); break; }
    const before = spentNow();
    const list = byCase.get(n);
    const f = list.length === 1 ? list[0] : { ...list[0], id: `case-${n}`, title: `${list.length} findings in ${list[0].file}`, group: list };
    const mini = copyRepo(all.dir);
    fs.mkdirSync(path.dirname(path.join(mini.dir, f.file)), { recursive: true });
    fs.copyFileSync(path.join(bench, f.file), path.join(mini.dir, f.file));
    const exp = expected.get(caseNo(f.file));
    log(`\n[${rows.length + 1}/${Math.min(cases.length, limit)}] ${f.file}: ${list.map((x) => `${x.rule}:${x.line}`).join(', ')} (expected: ${exp ? (exp.vulnerable ? `vulnerable, ${exp.category}` : `not vulnerable, ${exp.category}`) : 'unknown'})`);
    const row = await fixFinding(mini.dir, f);
    row.case = n; row.expected = exp ?? null; row.findings = list.length; row.rules = [...new Set(list.map((x) => x.rule))];
    row.usd = +(spentNow() - before).toFixed(4);
    if (ledgerFile && row.usd) fs.appendFileSync(ledgerFile, `${JSON.stringify({ at: new Date().toISOString().replace(/\.\d+Z$/, 'Z'), usd: row.usd, what: `security fix bench ${path.basename(out)} case ${n} (${model.label})` })}\n`);
    log(`  $${row.usd.toFixed(3)} (total $${spentNow().toFixed(2)})`);
    delete row.changed;
    rows.push(row);
    removeCopy(mini.dir);
    fs.writeFileSync(rowsFile, JSON.stringify(rows, null, 1));
  }
  removeCopy(all.dir);
  results.python = { cases: [...caseFiles].length, heldOutFindings: held.length, run: rows.length, total: tally(rows), truePositives: tally(rows.filter((r) => r.expected?.vulnerable)), falsePositives: tally(rows.filter((r) => r.expected && !r.expected.vulnerable)), rows };
}

// ---------------------------------------------------------------- real CVE fix commits

function changedHunks(repo, from, to) {
  const d = sh('git', ['diff', '-U0', from, to], repo).stdout;
  const hunks = [];
  let file = null;
  for (const line of d.split('\n')) {
    const f = /^\+\+\+ b\/(.+)$/.exec(line);
    if (f) { file = f[1]; continue; }
    const h = /^@@ -(\d+)(?:,(\d+))? \+\d+/.exec(line);
    if (h && file) hunks.push({ file, start: Number(h[1]), end: Number(h[1]) + Math.max(0, Number(h[2] ?? 1) - 1) });
  }
  return hunks;
}

// The places our edits touch, in the old file's lines (from the unified diff).
function ourHunks(diff) {
  const hunks = [];
  let file = null;
  for (const line of diff.split('\n')) {
    const f = /^--- a\/(.+)$/.exec(line);
    if (f) { file = f[1]; continue; }
    const h = /^@@ -(\d+)(?:,(\d+))? /.exec(line);
    if (h && file) hunks.push({ file, start: Number(h[1]), end: Number(h[1]) + Math.max(0, Number(h[2] ?? 1) - 1) });
  }
  return hunks;
}

const isTest = (f) => /(^|\/)(tests?|testing)\/|(^|\/)test_[^/]+\.py$|_test\.py$|(^|\/)conftest\.py$/.test(f);

if (arg('cves') && !merging) {
  const list = JSON.parse(fs.readFileSync(path.resolve(arg('cves')), 'utf8'));
  const cache = path.resolve(arg('cache', path.join(out, 'repos')));
  fs.mkdirSync(cache, { recursive: true });
  const rows = [];
  // The list is in a fixed order; the first `want` commits whose upstream fix changes Python code
  // count (chosen before any result was seen).
  const want = Number(arg('want', list.length));
  let counted = 0;
  for (const c of list) {
    if (counted >= want || rows.length >= limit) break;
    const row = { cve: c.id, class: c.class, repo: c.repo, fix: c.fix, findings: [], status: null };
    rows.push(row);
    const dir = path.join(cache, c.repo.replace(/^https?:\/\//, '').replace(/[^\w.-]+/g, '_'));
    if (!fs.existsSync(path.join(dir, '.git'))) {
      if (!flag('allow-download')) { row.status = 'not downloaded (run with --allow-download)'; continue; }
      const cl = sh('git', ['clone', '-q', '--filter=blob:none', '--no-checkout', c.repo, dir], cache, 30 * 60_000);
      if (cl.code !== 0) { row.status = `clone failed: ${cl.stderr.slice(-300)}`; continue; }
    }
    if (sh('git', ['cat-file', '-e', `${c.fix}^{commit}`], dir).code !== 0) {
      if (!flag('allow-download') || sh('git', ['fetch', '-q', 'origin', c.fix], dir, 20 * 60_000).code !== 0) { row.status = 'fix commit not available'; continue; }
    }
    sh('git', ['checkout', '-q', '--force', `${c.fix}^`], dir);
    const up = changedHunks(dir, `${c.fix}^`, c.fix);
    const upCode = up.filter((h) => !isTest(h.file));
    const upTests = [...new Set(up.filter((h) => isTest(h.file)).map((h) => h.file))];
    if (!upCode.some((h) => h.file.endsWith('.py'))) { row.status = 'skipped: the upstream fix changes no Python code'; row.counted = false; sh('git', ['checkout', '-q', '--force', c.fix], dir); continue; }
    row.counted = true; counted++;
    const scan = await scanDir(dir);
    if (scan.error) { row.status = row.error = scan.error; continue; }
    const files = new Set(upCode.map((h) => h.file));
    const hits = scan.findings.filter((f) => files.has(f.file));
    row.upstream = { files: [...files], tests: upTests };
    if (!hits.length) { row.status = 'not detected: the engine reports nothing in the files the upstream fix changed'; continue; }
    row.status = 'detected';
    row.hits = hits.map((f) => `${f.rule} ${f.file}:${f.line}`);
    if (detectOnly) { sh('git', ['checkout', '-q', '--force', c.fix], dir); fs.writeFileSync(path.join(out, 'cve-detect.json'), JSON.stringify(rows, null, 1)); continue; }
    for (const f of hits) {
      log(`\n${c.id}: ${f.file}:${f.line} ${f.rule}`);
      const r = await fixFinding(dir, f);
      // Same place as upstream: one of our hunks within 15 lines of one of theirs in the same file.
      const ours = ourHunks(r.diff);
      r.samePlace = ours.some((o) => upCode.some((u) => u.file === o.file && o.start <= u.end + 15 && u.start <= o.end + 15));
      // Upstream's own tests of the fix, on our fixed version (when they can run here).
      if (r.label === LABEL.proven && upTests.length && r.changed) {
        const copy = copyRepo(dir);
        try {
          for (const [rel, [, after]] of Object.entries(r.changed)) fs.writeFileSync(path.join(copy.dir, rel), after);
          for (const t of upTests) {
            const s = sh('git', ['show', `${c.fix}:${t}`], dir);
            if (s.code === 0) { fs.mkdirSync(path.dirname(path.join(copy.dir, t)), { recursive: true }); fs.writeFileSync(path.join(copy.dir, t), s.stdout); }
          }
          const py = process.platform === 'win32' ? 'python' : 'python3';
          const t = sh(py, ['-m', 'pytest', '-q', '-p', 'no:cacheprovider', ...upTests], copy.dir, 15 * 60_000);
          const txt = t.stdout + t.stderr, ran = outcome({ code: t.code, out: txt }); // (all skipped also ends with 0)
          r.upstreamTests = ran.state === 'passed' ? 'pass' : t.code === 0 ? `no test ran: ${ran.said}` : /ModuleNotFoundError|ImportError|error collecting|No module named/.test(txt) ? 'could not run here (dependencies not installed)' : `fail: ${txt.split('\n').filter((l) => /FAILED|Error/.test(l)).slice(0, 3).join(' | ')}`;
        } finally { removeCopy(copy.dir); }
      }
      delete r.changed;
      row.findings.push(r);
    }
    sh('git', ['checkout', '-q', '--force', c.fix], dir);
    fs.writeFileSync(path.join(out, 'cve-rows.json'), JSON.stringify(rows, null, 1));
  }
  const fr = rows.flatMap((r) => r.findings);
  results.cves = { commits: rows.filter((r) => r.counted).length, skipped: rows.filter((r) => r.counted === false).map((r) => r.cve), detected: rows.filter((r) => r.status === 'detected').length, total: tally(fr), samePlace: fr.filter((f) => f.label === LABEL.proven && f.samePlace).length, upstreamTestsPass: fr.filter((f) => f.upstreamTests === 'pass').length, rows };
}

model?.close?.();
results.finished = new Date().toISOString();
fs.writeFileSync(path.join(out, 'results.json'), JSON.stringify(results, null, 1));

// A short summary.
const L = [`# Security fixes under the gates`, '', `AI: ${results.ai}. Started ${results.started}, finished ${results.finished}.`, ''];
const line = (name, t) => `| ${name} | ${t.findings} (${t.fixes} fixes) | ${t.proven} (${t.provenRate ?? '–'}%) | ${t.unproven} | ${t.suggestion} | ${t.regressions.newFinding} | ${t.withTests ? `${t.regressions.testsWorse} (tests were read for ${t.withTests} of ${t.fixes} fixes)` : 'no tests were read'} | ${t.regressions.buildRed} | ${t.regressions.stillFires} | ${Math.round(t.seconds / 60)} min |`;
L.push('| set | findings | proven | not proven | suggestion | rejected: new finding | rejected: tests worse | rejected: build or syntax red | rejected: still fires | time |', '|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|');
if (results.python) { L.push(line('BenchmarkPython held-out (odd)', results.python.total), line('… expected vulnerable', results.python.truePositives), line('… expected not vulnerable', results.python.falsePositives)); for (const [rule, t] of Object.entries(results.python.byRule ?? {})) L.push(line(`… cases with ${rule}`, t)); }
if (results.cves) L.push(line(`CVE fix commits (${results.cves.detected}/${results.cves.commits} detected)`, results.cves.total));
if (results.cves) L.push('', `CVE: proven fixes in the same place as upstream: ${results.cves.samePlace}; upstream's own tests pass on our fix: ${results.cves.upstreamTestsPass}.`);
fs.writeFileSync(path.join(out, 'RESULTS.md'), `${L.join('\n')}\n`);
console.log(L.join('\n'));
// Green only when nothing fell over.
const unread = (results.cves?.rows ?? []).filter((r) => r.error), broke = (results.python?.total.fell ?? 0) + (results.cves?.total.fell ?? 0);
for (const r of unread) console.error(`FELL OVER: ${r.cve}: ${r.error}`);
if (broke) console.error(`FELL OVER: ${broke} fix(es) our own code broke off at; "why" begins with "error:" in the rows. Not counted above`);
if (unread.length || broke) process.exitCode = 1;

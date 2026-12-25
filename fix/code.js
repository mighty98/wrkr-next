// `wrkr fix` for code review and security findings (the accessibility fixer is fix/index.js).
//
// One path for the command line and the MCP tool `fix`:
//   1. the finding (an id from the latest reports, or every finding of a report.json);
//   2. a patch: the one the finding came with, else (or when that fails its proof) one from the
//      user's own AI: their coding agent over ACP first (--agent claude), else
//      their key or endpoint. The model gets the finding and the files and answers with exact
//      edits plus, when it can, a small test that shows the problem;
//   3. proof, on a copy of the repository (the working tree is never touched here):
//        - the repro test fails before the edits and passes after them,
//        - security: the finding fires on a scan of the copy before, and not after,
//        - the build and the typecheck (when the project has them) are green after, as before;
//      a failed proof goes back to the model once, with what failed;
//   4. one of three labels: proven, with its diff; no proven fix, with why (what was tried is thrown
//      away: a patch nobody could prove is not offered); or suggestion (the advice only);
//   5. the caller applies a diff to the working tree only after a yes (or --yes in CI).
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { its, learn, ours, own, project, restore as putBack, together } from '../engine/secrets/index.js';
import { copyRepo, removeCopy } from './copy.js';
import { projectChecks, pythonBin, run, runSuite, show, suiteWorse } from './suite.js';

export const LABEL = { proven: 'proven', unproven: ours('no proven fix'), suggestion: 'suggestion' };
const CODE_AREAS = ['review', 'security', 'verify'];

// ---------------------------------------------------------------- findings

/** Findings of a wrkr.check/v1, a wrkr.report/v1, a tool's own JSON or a .wrkr/latest/<area>.json, each with its area. */
export function findingsOf(report) {
  if (!report || typeof report !== 'object') return [];
  if (Array.isArray(report)) return report.flatMap(findingsOf);
  if (Array.isArray(report.reports)) return report.reports.flatMap(findingsOf);
  if (Array.isArray(report.runs)) return report.runs.flatMap(findingsOf); // wrkr.check/v1 (wrkr check|review|security --json)
  // A run keeps the tool's own report in `result` (dependency details, unreachable ones): prefer it.
  const body = report.result && Array.isArray(report.result.findings) ? report.result : report;
  const area = report.check ?? report.area ?? body.check ?? guessArea(body);
  const list = [...(body.findings ?? []), ...(body.details?.unreachable ?? [])];
  return list.filter((f) => f && typeof f === 'object').map((f) => ({ area: f.check ?? area, finding: withDependency(f) }));
}

const ECOSYSTEM = { 'package.json': 'npm', 'package-lock.json': 'npm', 'yarn.lock': 'npm', 'pnpm-lock.yaml': 'npm', 'requirements.txt': 'PyPI', 'pyproject.toml': 'PyPI', 'poetry.lock': 'PyPI', 'go.mod': 'Go', 'Cargo.toml': 'crates.io', 'Cargo.lock': 'crates.io', 'pom.xml': 'Maven', 'build.gradle': 'Maven', 'Gemfile.lock': 'RubyGems', 'composer.json': 'Packagist', 'composer.lock': 'Packagist' };
/** wrkr.report/v1 findings keep only title and fix text: rebuild the dependency ("lodash@4.17.15: GHSA-…", "Upgrade lodash to 4.17.21 or later."). */
function withDependency(f) {
  if (f.dependency || f.rule !== 'vulnerable-dependency') return f;
  const m = /^(.+)@([^:\s]+):\s*(\S+)/.exec(f.title ?? '');
  if (!m) return f;
  const fixed = /\bto\s+v?([0-9][^\s,;]*?)\.?\s+or later/i.exec(f.fix?.description ?? '')?.[1] ?? null;
  const manifest = f.file ?? 'package.json';
  return { ...f, dependency: { package: m[1], version: m[2], advisory: m[3], fixed_in: fixed, manifest, ecosystem: ECOSYSTEM[manifest.split('/').pop()] ?? 'unknown' } };
}

function guessArea(body) {
  const id = body.findings?.[0]?.id ?? '';
  return /^security[:]/.test(id) ? 'security' : /^review[:]/.test(id) ? 'review' : 'review';
}

export function isCodeArea(area) { return CODE_AREAS.includes(area); }

const verParts = (v) => String(v ?? '').split(/[.+-]/).map((x) => (/^\d+$/.test(x) ? Number(x) : x));
export function newerVersion(a, b) {
  if (!a) return b; if (!b) return a;
  const x = verParts(a), y = verParts(b);
  for (let i = 0; i < Math.max(x.length, y.length); i++) {
    if (x[i] === y[i]) continue;
    if (x[i] === undefined) return b; if (y[i] === undefined) return a;
    return (typeof x[i] === 'number' && typeof y[i] === 'number' ? x[i] > y[i] : String(x[i]) > String(y[i])) ? a : b;
  }
  return a;
}

/**
 * Advisories of one vulnerable package are one fix (one upgrade fixes them all): they become one
 * finding with `group` (every advisory) and the highest fixed-in version.
 */
export function groupDependencies(items) {
  const out = [], byPkg = new Map();
  for (const it of items) {
    const d = it.finding.dependency;
    if (!d?.package) { out.push(it); continue; }
    const key = `${it.area}|${d.manifest}|${d.ecosystem}|${d.package}|${d.version}`;
    let g = byPkg.get(key);
    if (!g) { g = { area: it.area, finding: { ...it.finding, dependency: { ...d }, group: [] } }; byPkg.set(key, g); out.push(g); }
    g.finding.group.push(it.finding);
    g.finding.dependency.fixed_in = newerVersion(g.finding.dependency.fixed_in, d.fixed_in);
  }
  for (const g of byPkg.values()) {
    const f = g.finding, d = f.dependency;
    if (f.group.length > 1) {
      f.title = ours`${d.package}@${d.version}: ${own(f.group.length)} advisories (${f.group.map((x) => x.dependency.advisory).join(', ')})`;
      f.fix = { description: ours`Upgrade ${d.package} to ${d.fixed_in} or later (fixes all ${own(f.group.length)}).` };
    }
  }
  return out;
}

/** Does any part of the finding (every advisory of a grouped dependency) still fire? */
export function firing(finding, findings) { return (finding.group ?? [finding]).some((f) => stillThere(f, findings)); }

/** How a repro test file is run: chosen by its extension, never a command from the model. */
export function testCommand(file, dir) {
  if (/\.(mjs|cjs|js)$/.test(file)) return { cmd: process.execPath, args: ['--test', file] };
  if (/\.py$/.test(file)) {
    const py = pythonBin();
    const hasPytest = spawnSync(py, ['-c', 'import pytest'], { cwd: dir, windowsHide: true }).status === 0;
    return hasPytest ? { cmd: py, args: ['-m', 'pytest', '-q', file] } : { cmd: py, args: [file] };
  }
  return null;
}

// ---------------------------------------------------------------- the model

// Strict JSON schema (the API's structured output needs every object closed and every field required).
const SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['kind', 'explanation', 'edits', 'test'],
  properties: {
    kind: { type: 'string', enum: ['patch', 'suggestion'] },
    explanation: { type: 'string' },
    edits: {
      type: 'array',
      items: { type: 'object', additionalProperties: false, required: ['file', 'find', 'replace'], properties: { file: { type: 'string' }, find: { type: 'string' }, replace: { type: 'string' } } },
    },
    test: {
      anyOf: [{ type: 'null' }, { type: 'object', additionalProperties: false, required: ['file', 'content'], properties: { file: { type: 'string' }, content: { type: 'string' } } }],
    },
  },
};

const MAX_FILE = 60_000;

function readSome(dir, rel) {
  try { const s = fs.readFileSync(path.join(dir, rel), 'utf8'); learn(s, rel); return s.length > MAX_FILE ? ours`${s.slice(0, MAX_FILE)}\n… (cut at ${own(MAX_FILE)} characters)` : s; } catch { return null; }
}

function findingText(area, f) {
  const dep = f.dependency ? ours`Dependency: ${f.dependency.package}@${f.dependency.version} in ${f.dependency.manifest} (${f.dependency.ecosystem}), advisor${f.group?.length > 1 ? ours`ies ${f.group.map((x) => x.dependency?.advisory).join(', ')}` : ours`y ${f.dependency.advisory}`}; upgrade to ${f.dependency.fixed_in ?? own('a fixed version')} or later` : null;
  return [
    ours`Check: ${area === 'review' ? own('code review') : own(area)}`,
    ours`Finding ${its(f, 'id')}: [${its(f, 'severity') ?? own('info')}] ${f.title ?? f.rule ?? own('finding')}`,
    f.rule ? ours`Rule: ${f.rule}${f.cwe ? ours` (${f.cwe})` : ''}` : null,
    f.file ? ours`Where: ${f.file}${f.line ? ours`:${its(f, 'line')}${f.endLine && f.endLine !== f.line ? `-${f.endLine}` : ''}` : ''}` : null,
    f.message ? ours`What: ${f.message}` : null,
    f.evidence ? ours`Evidence: ${typeof f.evidence === 'string' ? f.evidence : JSON.stringify(f.evidence)}` : null,
    f.attack ? ours`Attack: ${f.attack}` : null,
    dep,
    f.fix?.description ? ours`Suggested fix: ${f.fix.description}` : null,
    f.fix?.patch ? ours`The checking tool proposed this patch (use it if it is right):\n${f.fix.patch}` : null,
    // Several findings in one place are one fix: every one must be gone.
    !f.dependency && f.group?.length > 1 ? ours`All ${own(f.group.length)} findings to fix here (each must be gone after your change):\n${f.group.map((g) => ours`- ${g.rule ?? g.title} at ${g.file}${g.line ? ours`:${its(g, 'line')}` : ''}: ${g.message ?? g.title ?? ''}`).join('\n')}` : null,
  ].filter(Boolean).join('\n');
}

export function buildPrompt({ area, finding, dir, files, feedback }) {
  const f = finding;
  const shown = new Set();
  const parts = [];
  const add = (rel) => {
    if (!rel || shown.has(rel)) return;
    const s = readSome(dir, rel);
    if (s == null) return;
    shown.add(rel);
    parts.push(ours`=== ${rel} ===\n${s}`);
  };
  add(f.file);
  if (f.dependency?.manifest) add(f.dependency.manifest);
  add('package.json');
  for (const p of ['pyproject.toml', 'requirements.txt']) if (files.includes(p)) add(p);
  // One existing test file shows the project's test style.
  const testFile = files.find((x) => /(^|\/)(test|tests|__tests__)\/|\.(test|spec)\.[cm]?[jt]s$|(^|\/)test_[^/]+\.py$/.test(x));
  if (testFile) add(testFile);
  const kind = area === 'security' && f.dependency ? 'dependency' : area;
  const testAsk = kind === 'dependency'
    ? ours('No test is needed for a dependency upgrade: set "test" to null. Edit the manifest (and its lockfile only if one is shown) to the fixed version.')
    : area === 'security'
      ? ours('If the problem can be shown by a small test that needs no network, database or server (for example with a fake db object that records the query and its parameters), write one in "test"; otherwise set "test" to null. The security scan is run again on the changed copy either way.')
      : ours('Write a small test in "test" that shows the problem: it must FAIL on the current code and PASS after your edits. Use the language of the file and only the standard library (Node: node:test and node:assert; Python: plain assert or pytest). Put it in a new file (for example test/wrkr-fix-<name>.test.mjs or tests/test_wrkr_fix_<name>.py), importing the code by a relative path.');
  return [
    ours('You are the fix agent of thewrkr. Fix exactly one finding with the smallest correct change. Do not edit files or run commands yourself: answer with the edits; they are applied and proven on a copy.'),
    '',
    findingText(area, f),
    '',
    ours('Repository files (first 300):'),
    files.slice(0, 300).join('\n'),
    '',
    ...parts,
    '',
    ours('Answer:'),
    ours('- "kind": "patch" with "edits", or "suggestion" with no edits when a safe code change is not possible here (say why in "explanation").'),
    ours('- Each edit: "file" (path from the repository top), "find" (text copied exactly from that file, occurring exactly once, a few lines long), "replace" (what it becomes). For a new file: "find" is "" and "replace" is the whole file.'),
    ours('- Keep the code style; change nothing unrelated.'),
    ours`- ${testAsk}`,
    ours('- "explanation": one or two plain sentences: what was wrong and what the change does.'),
    ...(feedback ? ['', ours`Your previous answer did not pass the proof: ${feedback}`, ours('Answer again with corrected edits (and test).')] : []),
  ].join('\n');
}

/**
 * The model: { label, ask(prompt) -> JSON, close() }, from the resolved AI source
 * (cli/ai: { source: 'agent'|'key'|'endpoint', agent, endpoint }).
 */
export async function modelFor(ai, { cwd, log = () => {} } = {}) {
  // The review engine's ACP client and agent list, named literally so the package check can see them.
  const { extractJSON, schemaErrors } = await import('#review/src/model/acp.js');
  if (ai?.source === 'agent') {
    const [{ AcpAgent }, { agentChoice }] = await Promise.all([import('#review/src/model/acp.js'), import('#review/src/model/agents.js')]);
    const choice = agentChoice(ai.agent && ai.agent !== 'custom' ? ai.agent : undefined) ?? agentChoice('claude');
    const a = new AcpAgent(choice, { cwd, timeoutMs: Number(process.env.WRKR_AGENT_TIMEOUT_MS) || 15 * 60_000 });
    return {
      label: ours`${choice.label} over ACP (your plan pays)`, cost: () => 0, calls: 0,
      async ask(prompt) {
        const tail = ours`\n\nAnswer with exactly one JSON object and nothing else (no prose, no code fence). It must match this JSON Schema:\n${own(JSON.stringify(SCHEMA))}`;
        let p = prompt + tail;
        for (let i = 0; i < 2; i++) {
          const r = await a.prompt(p);
          this.calls++;
          const j = extractJSON(r.text);
          const errs = j ? schemaErrors(j, SCHEMA) : [ours('the answer was not JSON')];
          if (!errs.length) return j;
          log(ours`  the agent's answer could not be used (${together(errs.slice(0, 2), '; ')}); asking again`);
          p = ours`${prompt}\n\nYour previous answer could not be used: ${together(errs.slice(0, 5), '; ')}.${tail}`;
        }
        throw new Error(ours('the agent gave no usable answer after a retry'));
      },
      close() { try { a.close(); } catch { /* gone */ } },
    };
  }
  if (ai?.source === 'key' || ai?.source === 'endpoint') {
    const llm = await import('#review/src/model/llm.js');
    if (ai.source === 'endpoint') llm.useEndpoint(ai.endpoint); else llm.resetClient();
    const ledger = new llm.Ledger();
    const model = process.env.WRKR_FIX_MODEL || 'claude-opus-5-5';
    return {
      label: ai.source === 'key' ? ours`your Anthropic key (${model})` : ours`your endpoint ${ai.endpoint} (${model})`,
      cost: () => ledger.total, calls: 0,
      async ask(prompt) {
        this.calls++;
        const r = await llm.callJSON({ ledger, stage: 'fix', model, system: [ours('You are the fix agent of thewrkr.')], user: prompt, schema: SCHEMA, maxTokens: 16000 });
        if (!r.json) throw new Error(r.refused ? ours('the model declined') : ours('the model answered with no JSON'));
        const errs = schemaErrors(r.json, SCHEMA);
        if (errs.length) throw new Error(ours`the model's answer did not match: ${together(errs.slice(0, 3), '; ')}`);
        return r.json;
      },
      close() {},
    };
  }
  return null;
}

// ---------------------------------------------------------------- edits and diff

const inside = (dir, rel) => { const p = path.resolve(dir, rel); return p.startsWith(path.resolve(dir) + path.sep) ? p : null; };

/** Apply find/replace edits to the copy; returns { changed: {rel: [before|null, after]}, error }. */
export function applyEdits(dir, edits) {
  const changed = {};
  for (const e of edits) {
    const rel = String(e.file).replace(/\\/g, '/').replace(/^\.\//, '');
    const p = inside(dir, rel);
    if (!p || rel.split('/').some((x) => x === '.git' || x === 'node_modules')) return { error: ours`the edit names a file outside the repository: ${e.file}` };
    const before = changed[rel] ? changed[rel][1] : fs.existsSync(p) ? fs.readFileSync(p, 'utf8') : null;
    let after;
    if (e.find === '') {
      if (before != null && before !== '') return { error: ours`${rel} already exists; an edit with an empty "find" only creates new files` };
      after = e.replace;
    } else {
      if (before == null) return { error: ours`${rel} does not exist` };
      // Match line endings: the model sees and answers in \n; the file may be CRLF.
      const crlf = before.includes('\r\n');
      const find = crlf ? e.find.replace(/\r?\n/g, '\r\n') : e.find;
      const repl = crlf ? e.replace.replace(/\r?\n/g, '\r\n') : e.replace;
      const n = before.split(find).length - 1;
      if (n !== 1) return { error: ours`in ${rel}, the text to replace occurs ${own(n)} times (it must occur exactly once): ${JSON.stringify(e.find.slice(0, 120))}` };
      after = before.replace(find, () => repl);
    }
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, after);
    changed[rel] = [changed[rel] ? changed[rel][0] : before, after];
  }
  return { changed };
}

/** Apply a unified diff to the copy; the same answer as applyEdits. */
export function applyDiff(dir, diff) {
  const git = (args) => spawnSync('git', ['-c', 'core.autocrlf=false', 'apply', '--recount', '--unidiff-zero', ...args, '-'], { cwd: dir, encoding: 'utf8', windowsHide: true, input: diff.endsWith('\n') ? diff : `${diff}\n`, env: { ...process.env, GIT_CEILING_DIRECTORIES: path.dirname(dir) } });
  const list = git(['--numstat']);
  const files = (list.stdout ?? '').split('\n').filter(Boolean).map((l) => l.split('\t')[2]);
  if (list.status !== 0 || !files.length) return { error: ours`the patch cannot be read: ${(list.stderr ?? '').trim().split('\n')[0]}` };
  const outside = files.find((f) => !inside(dir, f) || f.split('/').some((x) => x === '.git' || x === 'node_modules'));
  if (outside) return { error: ours`the patch names a file outside the repository: ${outside}` };
  const read = (f) => (fs.existsSync(path.join(dir, f)) ? fs.readFileSync(path.join(dir, f), 'utf8') : null);
  const before = files.map(read);
  const r = git([]);
  if (r.status !== 0) return { error: ours`the patch does not apply: ${(r.stderr ?? '').trim().split('\n')[0]}` };
  return { changed: Object.fromEntries(files.map((f, i) => [f, [before[i], read(f)]])) };
}

/** A unified diff (git apply format) of changed files: { rel: [before|null, after] }. */
export function unifiedDiff(changed) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wrkr-diff-'));
  let out = '';
  try {
    for (const [rel, [before, after]] of Object.entries(changed)) {
      const a = path.join(tmp, 'a', rel), b = path.join(tmp, 'b', rel);
      fs.mkdirSync(path.dirname(a), { recursive: true }); fs.mkdirSync(path.dirname(b), { recursive: true });
      if (before != null) fs.writeFileSync(a, before);
      if (after != null) fs.writeFileSync(b, after);
      const r = spawnSync('git', ['-c', 'core.autocrlf=false', 'diff', '--no-index', '--no-color', '--no-prefix', '--', before != null ? `a/${rel}` : '/dev/null', after != null ? `b/${rel}` : '/dev/null'], { cwd: tmp, encoding: 'utf8', windowsHide: true });
      out += r.stdout ?? '';
    }
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
  return out;
}

// ---------------------------------------------------------------- proof

/**
 * Is the finding still reported? An id is made of the rule, the file and the code it is about, not of
 * the line, so it stays when lines move. (A finding that comes back under a new id, its code merely
 * rewritten, is a new finding of the changed copy, and those fail the proof too.)
 */
export function stillThere(f0, findings) {
  return findings.some((f) => {
    if (f0.dependency && f.dependency) return f.dependency.package === f0.dependency.package && f.dependency.advisory === f0.dependency.advisory;
    if (f0.id && f.id) return f.id === f0.id;
    return f.rule === f0.rule && f.file === f0.file;
  });
}

function runTest(dir, file) {
  const c = testCommand(file, dir);
  if (!c) return { code: null, out: ours`no runner for ${file}` };
  return { ...run(c.cmd, c.args, { cwd: dir, timeoutMs: 5 * 60_000 }), cmd: show(path.basename(c.cmd).replace(/\.exe$/i, ''), c.args) };
}

/**
 * Prove one model answer on the copy. Returns { ok, steps: [{name, result, detail}], why, changed }.
 * The copy is restored to its first state when this returns.
 */
async function prove({ dir, area, finding, answer, baseline, scan, scanBefore = null, suiteBefore = null }) {
  const steps = [];
  const changedAll = {};
  const restore = () => {
    for (const [rel, [before]] of Object.entries(changedAll)) {
      const p = path.join(dir, rel);
      if (before == null) fs.rmSync(p, { force: true }); else fs.writeFileSync(p, before);
    }
  };
  const fail = (why) => { restore(); return { ok: false, steps, why, changed: changedAll }; };
  try {
    // The repro test, on the code as it is: it must fail.
    let test = answer.test && answer.test.file && answer.test.content ? answer.test : null;
    if (test) {
      const tr = applyEdits(dir, [{ file: test.file, find: '', replace: test.content }]);
      if (tr.error) return fail(ours`the test could not be written: ${tr.error}`);
      Object.assign(changedAll, tr.changed);
      const before = runTest(dir, Object.keys(tr.changed)[0]);
      if (before.code === 0) {
        steps.push({ name: ours('repro before'), result: ours('passed (it should fail)'), detail: before.cmd });
        if (area !== 'security') return fail(ours`the test passed on the code as it is, so it does not show the problem (${before.cmd})`);
        test = null; // security: the re-scan proves it; a test that does not show the problem is dropped
        restore(); for (const k of Object.keys(changedAll)) delete changedAll[k];
      } else if (before.code == null) {
        if (area !== 'security') return fail(before.out);
        test = null; restore(); for (const k of Object.keys(changedAll)) delete changedAll[k];
      } else steps.push({ name: ours('repro before'), result: ours('failed, as it should'), detail: before.cmd });
    } else if (area !== 'security') {
      steps.push({ name: 'repro', result: 'none', detail: ours('the model wrote no test') });
    }
    // The fix.
    const er = answer.diff ? applyDiff(dir, answer.diff) : applyEdits(dir, putBack(answer.edits));   // what was taken out before it was shown goes back in
    if (er.error) return fail(er.error);
    for (const [rel, v] of Object.entries(er.changed)) changedAll[rel] = changedAll[rel] ? [changedAll[rel][0], v[1]] : v;
    let reproOk = false;
    if (test) {
      const after = runTest(dir, test.file.replace(/\\/g, '/').replace(/^\.\//, ''));
      steps.push({ name: ours('repro after'), result: after.code === 0 ? 'passed' : 'failed', detail: after.code === 0 ? after.cmd : ours`${after.cmd}\n${after.out.slice(-1500)}` });
      if (after.code !== 0) return fail(ours`the test still fails after the edits:\n${after.out.slice(-1500)}`);
      reproOk = true;
    }
    // Security: the finding must not fire on a scan of the changed copy.
    let scanOk = false;
    if (area === 'security') {
      if (!scan) steps.push({ name: 're-scan', result: ours('not run'), detail: ours('the security tool is not installed here') });
      else {
        const r = await scan(dir);
        if (r.error) steps.push({ name: 're-scan', result: ours('could not run'), detail: r.error });
        else if (firing(finding, r.findings)) return fail(ours`the security scan still reports it after the edits (${finding.rule ?? finding.title})`);
        else {
          // No new findings: everything the scan reports now was there before the change.
          const fresh = scanBefore ? r.findings.filter((f) => !stillThere(f, scanBefore)) : [];
          if (fresh.length) return fail(ours`the change brings ${own(fresh.length)} new finding(s): ${together(fresh.slice(0, 3).map((f) => ours`${f.rule ?? f.title} in ${f.file}${f.line ? ours`:${its(f, 'line')}` : ''}`), '; ')}`);
          scanOk = true;
          steps.push({ name: 're-scan', result: 'gone', detail: ours`${own(r.findings.length)} other finding(s) remain${scanBefore ? own(', none new') : ''}` });
        }
      }
    }
    // Build and typecheck: green after, as before.
    let checksOk = true;
    for (const c of baseline) {
      const r = run(c.cmd, c.args, { cwd: dir });
      const now = r.code === 0;
      steps.push({ name: c.name, result: now ? 'green' : 'red', detail: ours`${show(c.name === 'typecheck' && c.cmd === process.execPath ? 'tsc' : c.cmd, c.cmd === process.execPath ? c.args.slice(1) : c.args)}${c.before ? '' : own(' (was red before the change too)')}${now ? '' : ours`\n${r.out.slice(-1500)}`}` });
      if (!now && c.before) return fail(ours`the ${own(c.name)} fails after the edits:\n${r.out.slice(-1500)}`);
      if (!now || !c.before) checksOk = false;
    }
    // The whole test suite: unchanged or better.
    if (suiteBefore) {
      const after = runSuite(dir);
      const worse = suiteWorse(suiteBefore, after);
      steps.push({ name: 'tests', result: worse ? 'worse' : ours('unchanged or better'), detail: ours`${after.cmd}: ${own(after.passed ?? '?')} passed, ${own(after.failed ?? '?')} failed (before ${own(suiteBefore.passed ?? '?')} / ${own(suiteBefore.failed ?? '?')})` });
      if (worse) return fail(ours`the tests got worse: ${worse}`);
    }
    const shown = reproOk || scanOk;
    const why = !shown ? (area === 'security' ? ours('the re-scan could not run') : ours('no test showed the problem before and its fix after'))
      : !checksOk ? ours('the build or typecheck was not green before the change') : null;
    restore();
    return { ok: true, proven: shown && checksOk, why, steps, changed: changedAll };
  } catch (e) { return fail(e.message); }
}

// ---------------------------------------------------------------- one finding

/**
 * Fix one finding. Returns
 *   { id, area, title, label, why, explanation, diff, changed: {rel: [before, after]}, steps, attempts }
 * with a diff only when it is proven.
 * Nothing is written to `root`; see applyFix.
 */
export async function fixOne({ root, area, finding, model, scan, log = () => {}, attempts: maxAttempts = 2, extraChecks = null, suite = true }) {
  const base = { id: finding.id, area, title: finding.title ?? finding.rule ?? 'finding', file: finding.file ?? null, line: finding.line ?? null };
  const advice = finding.fix?.description ?? finding.message ?? '';
  if (!isCodeArea(area)) return { ...base, label: LABEL.suggestion, why: ours`${own(area)} findings are fixed by their own fixer`, explanation: advice, diff: '', steps: [] };
  const came = finding.fix?.patch ?? null;
  if (!model && !came) return { ...base, label: LABEL.suggestion, why: ours('no AI is set up to write the patch. Sign in to your coding agent (`wrkr ai signin claude`) or set ANTHROPIC_API_KEY, then run wrkr fix again'), explanation: advice, diff: '', steps: [] };
  project(root);
  const copy = copyRepo(root);
  try {
    // Baseline on the untouched copy: build and typecheck, and (security) that the finding fires.
    const baseline = [...projectChecks(copy.dir), ...(extraChecks ? extraChecks(copy.dir) : [])].map((c) => ({ ...c, before: run(c.cmd, c.args, { cwd: copy.dir }).code === 0 }));
    for (const c of baseline) log(ours`  ${own(c.name)} before the change: ${c.before ? own('green') : own('red')}`);
    const suiteBefore = suite ? runSuite(copy.dir) : null;
    if (suiteBefore) log(ours`  tests before the change: ${own(suiteBefore.passed ?? '?')} passed, ${own(suiteBefore.failed ?? '?')} failed`);
    let preSteps = [], scanBefore = null;
    if (area === 'security' && scan) {
      const r = await scan(copy.dir);
      if (r.error) preSteps.push({ name: ours('scan before'), result: ours('could not run'), detail: r.error });
      else if (!firing(finding, r.findings)) return { ...base, label: LABEL.suggestion, why: ours('the security scan does not report this finding on the current code (already fixed, or found on another version)'), explanation: advice, diff: '', steps: [{ name: ours('scan before'), result: ours('not reported') }] };
      else { scanBefore = r.findings; preSteps.push({ name: ours('scan before'), result: ours('reported, as expected'), detail: ours`${own(r.findings.length)} finding(s) in all` }); }
    }
    let feedback = null, last = null;
    // The patch the finding came with costs nothing to try. (A review finding needs a test that shows
    // the problem, which only a model can write.)
    if (came && (area === 'security' || !model)) {
      const p = await prove({ dir: copy.dir, area, finding, answer: { diff: came, test: null }, baseline, scan, scanBefore, suiteBefore });
      for (const s of p.steps) log(ours`  ${own(s.name)}: ${own(s.result)}`);
      if (p.proven) return done(base, { explanation: advice }, p, preSteps, 0);
      if (!model) return none(base, { explanation: advice }, p, preSteps, 0);
      feedback = ours`the patch the checking tool proposed failed: ${p.why}`;
    }
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      log(ours`  asking ${model.label} for a patch${attempt > 1 ? own(' again (the first did not pass)') : ''}…`);
      const answer = await model.ask(buildPrompt({ area, finding, dir: copy.dir, files: copy.files, feedback }));
      if (answer.kind === 'suggestion' || !answer.edits?.length) {
        return { ...base, label: LABEL.suggestion, why: ours('the model proposed no code change'), explanation: answer.explanation || advice, diff: '', steps: preSteps, attempts: attempt };
      }
      const p = await prove({ dir: copy.dir, area, finding, answer, baseline, scan, scanBefore, suiteBefore });
      last = { answer, p };
      for (const s of p.steps) log(ours`  ${own(s.name)}: ${own(s.result)}`);
      if (p.proven) return done(base, answer, p, preSteps, attempt);
      feedback = p.why;
      log(ours`  not proven: ${String(p.why).split('\n')[0]}`);
    }
    return none(base, last.answer, last.p, preSteps, maxAttempts);
  } finally { removeCopy(copy.dir); }

  function done(b, answer, p, before, attempts) {
    return { ...b, label: LABEL.proven, why: null, explanation: answer.explanation, diff: unifiedDiff(p.changed), changed: p.changed, test: answer.test?.file ?? null, steps: [...before, ...p.steps], attempts };
  }
  // What was tried did not pass: it is not offered, only why, and what to do about the finding.
  function none(b, answer, p, before, attempts) {
    return { ...b, label: LABEL.unproven, why: p.why, explanation: advice || answer.explanation, diff: '', steps: [...before, ...p.steps], attempts };
  }
}

/** Write a fix's changed files into the working tree, refusing if any changed since the copy. */
// A fresh checkout (a fix branch) may have other line endings than the working tree the fix was
// made in (core.autocrlf): with eol, the files must match apart from line endings, and the result
// keeps the target file's line endings.
const lf = (x) => (x == null ? x : x.replace(/\r\n/g, '\n'));
export function applyFix(root, fix, { eol = false } = {}) {
  if (!fix.changed || !Object.keys(fix.changed).length) return { ok: false, why: ours('nothing to apply') };
  const crlf = {};
  for (const [rel, [before]] of Object.entries(fix.changed)) {
    const p = path.join(root, rel);
    const now = fs.existsSync(p) ? fs.readFileSync(p, 'utf8') : null;
    if (now !== before && !(eol && lf(now) === lf(before))) return { ok: false, why: ours`${rel} changed since the fix was made; run wrkr fix again` };
    crlf[rel] = eol && now != null && now.includes('\r\n') && !(before ?? '').includes('\r\n');
  }
  for (const [rel, [, after]] of Object.entries(fix.changed)) {
    const p = path.join(root, rel);
    fs.mkdirSync(path.dirname(p), { recursive: true });
    if (after == null) fs.rmSync(p, { force: true }); else fs.writeFileSync(p, crlf[rel] ? lf(after).replace(/\n/g, '\r\n') : after);
  }
  return { ok: true, files: Object.keys(fix.changed) };
}

/** Text for people: one block per fix. */
export function fixText(fx, { diff = true } = {}) {
  const L = [ours`${own(fx.label.toUpperCase())}: ${fx.title}${fx.file ? ours` (${fx.file}${fx.line ? ours`:${its(fx, 'line')}` : ''})` : ''}  id: ${its(fx, 'id')}`];
  if (fx.explanation) L.push(fx.explanation);
  for (const s of fx.steps ?? []) L.push(ours`  - ${own(s.name)}: ${own(s.result)}${s.detail && !/\n/.test(s.detail) ? ours` (${s.detail})` : ''}`);
  if (fx.why && fx.label !== LABEL.proven) L.push(ours`  why not: ${String(fx.why).split('\n')[0]}`);
  if (diff && fx.diff) L.push('', fx.diff.trimEnd());
  return L.join('\n');
}

// ---------------------------------------------------------------- the security scan

/** A scan(dir) function over the security tool, or null when it is not installed. */
export function securityScanner(runTool) {
  if (!runTool) return null;
  return async (dir) => {
    const r = await runTool(dir);
    if (r.missing) return { error: ours('the security tool is not installed') };
    if (r.error) return { error: r.error };
    return { findings: findingsOf({ check: 'security', ...r.data }).map((x) => x.finding) };
  };
}

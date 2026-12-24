// The first part of a check is for somebody in front of a terminal. Everybody else gets one whole result and nothing before
// it. (verify itself is a stand-in here: what is shown, and to whom, is what this is about.)
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { complete, onlyFirst, tellFinding } from '../engine/first.js';
import { makeTools } from './mcp-tools.js';
import { makeRun } from './runs.js';
import { Outside } from './verify/outside.js';
import { inFront } from './wrkr.js';

const CLI = fileURLToPath(new URL('./wrkr.js', import.meta.url)), at = (p) => pathToFileURL(fileURLToPath(new URL(p, import.meta.url))).href;
const RESULT = { target: { base: 'main' }, mode: 'screens', compared: true, screens: ['/'], flows: [], notes: [], exercised: { state: 'ran', files: ['app.js'] }, seconds: 40,
  findings: [{ id: 'aa11', rule: 'verify/changed-flow', severity: 'medium', title: 'Changed, needs a look: click "Pay"', message: 'What changed: the sum.', file: 'app.js', line: 2 }] };
const STAND_IN = `import { onlyFirst, tellFinding } from ${JSON.stringify(at('../engine/first.js'))};
export async function verifyLocal(opts) {
  if (opts.early) { tellFinding(opts.log, { file: 'app.js', line: 2, title: 'Changed, needs a look: click "Pay"', detail: 'What changed: the sum. (12 s)' }); opts.log(onlyFirst('the check is through')); }
  return { ...${JSON.stringify(RESULT)}, ...(opts.early ? { first_look: { shown: 1 } } : {}) };
}`;

/** `wrkr verify` in a terminal (the pipes say they are one), with this added. */
function wrkr(args, env = {}, { command = ['verify', '--ai', 'none'], pushed = false } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'wrkr-first-')), repo = join(dir, 'app'), git = (...a) => spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.test', ...a], { cwd: repo });
  try {
    writeFileSync(join(dir, 'verify.mjs'), STAND_IN);
    const hooks = `export async function resolve(s, c, next) { return /verify\\/index\\.js$/.test(s) ? { url: ${JSON.stringify(pathToFileURL(join(dir, 'verify.mjs')).href)}, shortCircuit: true } : next(s, c); }`;
    writeFileSync(join(dir, 'first.mjs'), `import { register } from 'node:module';\nregister(${JSON.stringify(`data:text/javascript,${encodeURIComponent(hooks)}`)});\nprocess.stdout.isTTY = process.stderr.isTTY = true;\n`);
    spawnSync('git', ['init', '-qb', 'main', repo]); writeFileSync(join(repo, 'app.js'), 'export const a = 1;\n'); git('add', '-A'); git('commit', '-qm', 'one'); writeFileSync(join(repo, 'app.js'), 'export const a = 2;\n');
    const clean = { ...process.env, WRKR_VERIFY_WORLD: 'off' }; for (const k of ['CI', 'WRKR_JOB_DIR', 'WRKR_HOOK_RUN', 'GITHUB_ACTIONS', 'NODE_TEST_CONTEXT']) delete clean[k];
    const first = pathToFileURL(join(dir, 'first.mjs')).href;
    let input;
    if (pushed) { const was = git('rev-parse', 'HEAD').stdout.toString().trim(); git('commit', '-qam', 'two'); input = `refs/heads/main ${git('rev-parse', 'HEAD').stdout.toString().trim()} refs/heads/main ${was}\n`; }
    const r = spawnSync(process.execPath, [CLI, ...command, ...args], { cwd: repo, input, env: { ...clean, ...env, NODE_OPTIONS: `--import=${first}` }, encoding: 'utf8', windowsHide: true, timeout: 60_000 });
    return { out: r.stdout, err: r.stderr, last: r.stdout.trim().split('\n').at(-1) };
  } finally { rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); }
}

test('at a terminal the first finding is told at once, and the last line says that this was all', () => {
  const r = wrkr([]);
  assert.match(r.err, /app\.js:2 Changed, needs a look: click "Pay"\n {2}What changed: the sum\. \(12 s\)\nThis is only the first part\. The rest comes when the check is through\./);
  assert.equal(r.last, 'Complete: the check is through. 1 of these was in the first part.');
});

test('--json and --sarif: one whole result, and nothing else on stdout', () => {
  const json = wrkr(['--json']), sarif = wrkr(['--sarif']);
  assert.equal(JSON.parse(json.out).runs[0].findings.length, 1);
  assert.equal(JSON.parse(sarif.out).runs.length > 0, true);
  for (const r of [json, sarif]) assert.doesNotMatch(r.out + r.err, /first part|Complete:/);
});

test('CI, a hook and a run in the background: no first part, and no word of one', () => {
  const whole = (r, who) => { assert.match(r.out, /click "Pay"/, `${who}: ${r.out}${r.err}`); assert.doesNotMatch(r.out + r.err, /first part|Complete:/, who); };
  whole(wrkr(['--scope', 'change', '--base', 'main'], { CI: 'true' }), 'CI');
  // our own hook, started by git at a terminal, whose terminal it inherits
  whole(wrkr([], { WRKR_HOOK_CHECKS: 'verify', WRKR_AI: 'none' }, { command: ['hook', 'run', 'pre-push'], pushed: true }), 'a hook');
  assert.equal(inFront({}, { env: {}, stdout: { isTTY: true }, stderr: { isTTY: true } }), true);
  for (const [opts, env, tty] of [[{ quiet: true }, {}, true], [{}, { WRKR_JOB_DIR: '/x' }, true], [{}, {}, false]]) assert.equal(inFront(opts, { env, stdout: { isTTY: tty }, stderr: { isTTY: true } }), false);
});

test('a tool of an agent (MCP) asks for no first part', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'wrkr-first-')), asked = [];
  try {
    spawnSync('git', ['init', '-qb', 'main', dir]);
    const tools = makeTools({ root: dir, env: {}, browser: async () => ({ ok: true }), worldAvailability: null, log: () => {}, verify: async (o) => { asked.push(o.early); return structuredClone(RESULT); } });
    const r = await tools.find((t) => t.name === 'verify_change').run({});
    assert.deepEqual(asked, [false]);
    assert.doesNotMatch(r.content[0].text, /first part|Complete:/);
  } finally { rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); }
});

test('the words of the first part are the same for every check', () => {
  const said = []; tellFinding((l) => said.push(l), { file: 'a.js', line: 3, title: 'T', detail: 'D' }); tellFinding((l) => said.push(l), { title: 'No place' });
  assert.deepEqual(said, ['a.js:3 T', '  D', 'No place']);
  assert.equal(onlyFirst('all is read', { none: true }), 'This is only the first part, and nothing in it is certainly wrong. The rest comes when all is read.');
  assert.deepEqual([complete('it is through'), complete('it is through', 2)], ['Complete: it is through.', 'Complete: it is through. 2 of these were in the first part.']);
});

test('checked read only: only where something was held back that the app wanted to save', () => {
  const run = (raw) => makeRun({ root: dirname(CLI), check: 'verify', raw: { ...RESULT, findings: [], ...raw } });
  assert.deepEqual([run({}).result, run({}).summary.headline], ['pass', 'nothing found']);
  const held = run({ read_only: 'nothing that changes data was sent to localhost:3999' });
  assert.equal(held.result, 'neutral'); assert.match(held.summary.headline, /^nothing found, but checked read only: nothing that changes data was sent to localhost:3999/);
  const o = new Outside(), places = ['localhost:5432'];
  assert.deepEqual([o.readOnly(), o.readOnly(places)], [[], []], 'nobody tried to save anything: checked in full, also where both share a database');
  o.held.set('stats.example.com', ['POST stats.example.com/collect']);
  assert.deepEqual([o.readOnly(), o.readOnly(places)], [[], []], 'a report to a statistics server is no data of the app');
  o.held.set('app', ['POST app/notes']);
  assert.deepEqual([o.readOnly(), o.readOnly(places)], [['app'], places]);
  const b = new Outside(); b.beside.add('http://localhost:3999'); b.held.set('localhost:3999', ['POST localhost:3999/x']);
  assert.deepEqual(b.readOnly(), ['localhost:3999']);
});

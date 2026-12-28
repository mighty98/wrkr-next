// The local page (cli/ui.js) and the background runs behind it (cli/jobs.js).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { argsFor, serve } from './ui.js';
import { keepFix } from './fixes.js';
import { makeRun, saveRun } from './runs.js';
import { startJob, readJob, listJobs, stopJob, describeJob, alive } from './jobs.js';

const wait = (ms) => new Promise((r) => setTimeout(r, ms));
// (How long a program takes to begin is the machine's affair: `wrkr status` took a minute beside other work. The end is only for what never comes, and says so.)
async function until(fn, ms = 600_000) { const t = Date.now(); while (Date.now() - t < ms) { const v = fn(); if (v) return v; await wait(200); } throw new Error(`waited ${ms / 1000} s for: ${fn}`); }

test('a run from the page becomes the wrkr command line it means', () => {
  assert.deepEqual(argsFor({ checks: ['security', 'review'], scope: 'change' })[0].args, ['check', '--checks', 'security,review', '--scope', 'change']);
  assert.deepEqual(argsFor({ checks: ['security'], scope: 'selected', only: 'src, /cart' })[0].args, ['check', '--checks', 'security', '--only', 'src,/cart']);
  const deep = argsFor({ checks: ['accessibility_deep', 'security'], scope: 'whole', url: 'http://localhost:3000' });
  assert.equal(deep.length, 2, 'the long accessibility run is a run of its own');
  assert.deepEqual(deep[0].args.slice(0, 4), ['accessibility', '--app-url', 'http://localhost:3000', '--explore']);
  assert.throws(() => argsFor({ checks: [] }), /at least one/);
  assert.throws(() => argsFor({ checks: ['security'], scope: 'selected', only: '' }), /name the files/);
  assert.throws(() => argsFor({ checks: ['accessibility_deep'] }), /address/);
  assert.throws(() => argsFor({ checks: ['accessibility'], url: 'file:///etc/passwd' }), /not a web address/);
  assert.deepEqual(argsFor({ checks: ['rm -rf', 'security'] })[0].args, ['check', '--checks', 'security'], 'unknown checks are dropped');
});

test('the page answers only with this session\'s token, on 127.0.0.1, and serves only the wrkr\'s own files', async () => {
  const root = mkdtempSync(join(tmpdir(), 'wrkr-ui-'));
  mkdirSync(join(root, '.wrkr'), { recursive: true });
  writeFileSync(join(root, '.wrkr', 'r.json'), '{"ok":1}');
  writeFileSync(join(root, 'secret.txt'), 'no');
  const { server, port, token } = await serve(root, { port: 0 });
  const base = `http://127.0.0.1:${port}`;
  try {
    assert.equal((await fetch(`${base}/`)).status, 200, 'the page itself has nothing in it');
    assert.equal((await fetch(`${base}/api/state`)).status, 401);
    assert.equal((await fetch(`${base}/api/state`, { headers: { 'X-Wrkr-Token': 'nope' } })).status, 401);
    const ok = await fetch(`${base}/api/state`, { headers: { 'X-Wrkr-Token': token } });
    assert.equal(ok.status, 200);
    assert.deepEqual((await ok.json()).findings, []);
    const now = await (await fetch(`${base}/api/change`, { headers: { 'X-Wrkr-Token': token } })).json();
    assert.equal(now.auto, 'whole', 'no git: the whole project');
    assert.equal((await fetch(`${base}/file?t=${token}&p=.wrkr/r.json`)).status, 200);
    assert.equal((await fetch(`${base}/file?t=${token}&p=secret.txt`)).status, 404);
    assert.equal((await fetch(`${base}/file?t=${token}&p=.wrkr/../secret.txt`)).status, 404);
    const r = await fetch(`${base}/api/run`, { method: 'POST', headers: { 'X-Wrkr-Token': token }, body: JSON.stringify({ checks: [] }) });
    assert.equal(r.status, 400);
    assert.match((await r.json()).error, /at least one/);
  } finally { server.close(); rmSync(root, { recursive: true, force: true }); }
});

test('a background run: started, followed, stopped (kept), listed', async () => {
  const root = mkdtempSync(join(tmpdir(), 'wrkr-job-'));
  try {
    // (wrkr ui runs until it is stopped: a long run to stop.)
    const j = startJob(root, ['ui', '--no-open', '--port', '0'], { env: { ...process.env, CI: '' } });
    assert.ok(alive(j.pid));
    assert.equal(readJob(root, j.id).state, 'running');
    const s = stopJob(root, j.id);
    assert.equal(s.state, 'stopped');
    await until(() => !alive(j.pid));
    assert.equal(alive(j.pid), false);
    assert.match(describeJob(readJob(root, j.id)), /stopped[\s\S]*wrkr resume/);
    // A short run ends by itself and says so.
    const k = startJob(root, ['status']);
    const done = await until(() => { const x = readJob(root, k.id); return x.state === 'done' && x; });
    assert.equal(done.state, 'done');
    await until(() => !alive(k.pid));
    assert.deepEqual(listJobs(root).map((x) => x.id).sort(), [j.id, k.id].sort());
  } finally {
    // (A run that still goes has the folder for its own, and Windows does not let it be removed then: that would hide what went wrong.)
    for (const x of listJobs(root)) if (alive(x.pid)) stopJob(root, x.id);
    await until(() => !listJobs(root).some((x) => alive(x.pid)));
    rmSync(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 });
  }
});

/** A project with one finding of the review in it, and the page's server on it. */
async function withFinding(use) {
  const root = mkdtempSync(join(tmpdir(), 'wrkr-ui-'));
  writeFileSync(join(root, 'shop.js'), 'export const due = [];\nexport const pay = (sum) => due.push(sum);\n');
  saveRun(root, makeRun({ root, check: 'review', raw: { findings: [{ id: 'review:a1', file: 'shop.js', line: 2, severity: 'high', title: 'The second payment also takes the money of the first order', message: 'The list is never emptied.' }] } }));
  const { server, port, token } = await serve(root, { port: 0 });
  const ask = async (path, body) => { const r = await fetch(`http://127.0.0.1:${port}/api/${path}`, { method: body ? 'POST' : 'GET', headers: { 'X-Wrkr-Token': token }, ...(body ? { body: JSON.stringify(body) } : {}) }); return { status: r.status, body: await r.json() }; };
  try { await use({ root, ask, port }); } finally { server.close(); rmSync(root, { recursive: true, force: true }); }
}
const finding = async (ask) => (await ask('state')).body.findings[0];

test('a fix comes into the files only after a yes, and never over what somebody changed since', () => withFinding(async ({ root, ask }) => {
  const file = join(root, 'shop.js'), before = readFileSync(file, 'utf8'), after = before.replace('due.push(sum)', 'due.splice(0, due.length, sum)');
  assert.equal((await ask('findings/review:a1/take', {})).status, 400, 'there is none yet');
  keepFix(root, { id: 'review:a1', label: 'proven', steps: [{ name: 'repro after', result: 'passed' }], diff: '--- a/shop.js\n+++ b/shop.js\n', changed: { 'shop.js': [before, after] } });
  assert.equal((await finding(ask)).kept.taken, null);
  assert.equal(readFileSync(file, 'utf8'), before, 'writing a fix touches nothing');
  writeFileSync(file, `${before}// mine\n`);
  assert.match((await ask('findings/review:a1/take', {})).body.error, /changed since/);
  writeFileSync(file, before);
  assert.deepEqual((await ask('findings/review:a1/take', {})).body, { files: ['shop.js'] });
  assert.equal(readFileSync(file, 'utf8'), after);
  assert.ok((await finding(ask)).kept.taken);
}));

test('"not a problem, because" is learned for this repository, and can be taken back', () => withFinding(async ({ ask }) => {
  assert.equal((await ask('findings/review:a1/dismiss', { reason: '' })).status, 400, 'it wants a reason');
  await ask('findings/review:a1/dismiss', { reason: 'The bank empties the list.' });
  const { findings: [dismissed], learned } = (await ask('state')).body;
  assert.equal(dismissed.state, 'dismissed');
  assert.deepEqual(learned.map((l) => l.reason), ['The bank empties the list.']);
  await ask('findings/review:a1/reopen', {});
  assert.deepEqual([(await finding(ask)).state, (await ask('state')).body.learned], ['open', []]);
}));

test('a setting is written with everything else in the file as it was, and a wrong one never', () => withFinding(async ({ root, ask }) => {
  const file = join(root, '.wrkr.yml');
  await ask('settings', { name: 'review.enabled', value: false });
  assert.match(readFileSync(file, 'utf8'), /version: 1[\s\S]*review:\n {2}enabled: false/, 'the first one makes the file');
  writeFileSync(file, 'version: 1\n# we are careful here\nsecurity:\n  fail_on: low # everything\n');
  assert.equal((await ask('settings', { name: 'review.fail_on', value: 'sometimes' })).status, 400);
  await ask('settings', { name: 'review.fail_on', value: 'critical' });
  assert.equal(readFileSync(file, 'utf8'), 'version: 1\n# we are careful here\nsecurity:\n  fail_on: low # everything\nreview:\n  fail_on: critical\n');
  await ask('settings', { name: 'review.fail_on', value: null });
  assert.equal((await ask('state')).body.settings.values.review.fail_on, 'high', 'as we suggest again');
}));

test('the page may run its own script and nothing else, and asks no other site for anything', () => withFinding(async ({ port }) => {
  const r = await fetch(`http://127.0.0.1:${port}/`), policy = r.headers.get('content-security-policy'), html = await r.text();
  assert.match(policy, /default-src 'none'; script-src 'sha256-[\w+/=]+';/);
  assert.match(policy, /connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'/);
  for (const [, font] of html.matchAll(/url\("(\/fonts\/[^"]+)"\)/g)) assert.equal((await fetch(`http://127.0.0.1:${port}${font}`)).status, 200, font);
  assert.equal((await fetch(`http://127.0.0.1:${port}/fonts/..%2Fui.js`)).status, 401);
}));

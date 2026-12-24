'use strict';
// Runs inside the VS Code extension host.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vscode = require('vscode');

const WS = process.env.WRKR_TEST_WORKSPACE;
const uri = (rel) => vscode.Uri.file(path.join(WS, rel));
const state = () => vscode.commands.executeCommand('wrkr._state');
const calls = () => fs.readFileSync(process.env.WRKR_FAKE_LOG, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
const checkCalls = () => calls().filter((c) => c.args[0] === 'check');
const until = async (fn, what, ms = 20000) => {
  const t = Date.now();
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() - t > ms) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 100));
  }
};
const cfg = () => vscode.workspace.getConfiguration('wrkr');
const finished = async (n) => until(async () => { const x = await state(); return !x.running && checkCalls().length >= n ? x : null; }, `check #${n}`);

const tests = [];
const test = (name, fn) => tests.push([name, fn]);

test('activates and registers its commands', async () => {
  const ext = vscode.extensions.getExtension('thewrkr.thewrkr-vscode');
  assert.ok(ext, 'the extension is loaded');
  await ext.activate();
  const all = await vscode.commands.getCommands(true);
  for (const c of ['wrkr.check', 'wrkr.checkBranch', 'wrkr.checkChoose', 'wrkr.openPanel', 'wrkr.fix', 'wrkr.explain', 'wrkr.dismiss', 'wrkr.clear', 'wrkr.showAi']) assert.ok(all.includes(c), c);
});

test('Check my change: runs wrkr check --json on the working tree and shows findings as diagnostics', async () => {
  await vscode.commands.executeCommand('wrkr.check');
  const st = await finished(1);
  assert.equal(st.findings.length, 3);
  assert.equal(st.ai, 'your coding agent (claude)');
  const call = checkCalls()[0];
  assert.deepEqual(call.args, ['check', '--json', '--checks', 'review,security']);
  assert.equal(fs.realpathSync(call.cwd).toLowerCase(), fs.realpathSync(WS).toLowerCase());
  const inv = vscode.languages.getDiagnostics(uri('src/invites.js'));
  assert.equal(inv.length, 2);
  assert.ok(inv.every((d) => d.source === 'the wrkr' && d.severity === vscode.DiagnosticSeverity.Error));
  assert.deepEqual(inv.map((d) => d.range.start.line).sort(), [2, 4]);
  const sync = vscode.languages.getDiagnostics(uri('src/sync.js'));
  assert.equal(sync.length, 1);
  assert.equal(sync[0].severity, vscode.DiagnosticSeverity.Warning);
  assert.match(sync[0].message, /retry loop never gives up/);
});

test('CodeLens: Fix, Explain and Not a problem above each finding', async () => {
  await vscode.workspace.openTextDocument(uri('src/invites.js'));
  const lenses = await vscode.commands.executeCommand('vscode.executeCodeLensProvider', uri('src/invites.js'));
  const titles = lenses.map((l) => l.command?.title);
  assert.equal(lenses.length, 8);
  assert.equal(titles.filter((t) => t === 'Fix').length, 2);
  assert.equal(titles.filter((t) => t === 'Explain').length, 2);
  assert.equal(titles.filter((t) => t === 'Not a problem').length, 2);
  assert.ok(titles.some((t) => /the wrkr \(critical\): SQL built from user input/.test(t)), titles.join(' | '));
});

test('Quick fix menu offers fix, explain and not a problem on the finding line', async () => {
  await vscode.workspace.openTextDocument(uri('src/sync.js'));
  const diags = vscode.languages.getDiagnostics(uri('src/sync.js'));
  const acts = await vscode.commands.executeCommand('vscode.executeCodeActionProvider', uri('src/sync.js'), diags[0].range, vscode.CodeActionKind.QuickFix.value);
  const titles = acts.map((a) => a.title);
  assert.ok(titles.some((t) => /^the wrkr: fix .The retry loop/.test(t)), titles.join(' | '));
  assert.ok(titles.includes('the wrkr: explain this'));
  assert.ok(titles.includes('the wrkr: not a problem'));
});

test('the findings panel opens beside the editor', async () => {
  await vscode.commands.executeCommand('wrkr.openPanel');
  const tab = await until(() => vscode.window.tabGroups.all.flatMap((g) => g.tabs).find((t) => t.label === 'the wrkr: findings'), 'the panel tab');
  assert.ok(tab.input instanceof vscode.TabInputWebview);
});

test('Explain shows the CLI explanation in the panel state', async () => {
  await vscode.commands.executeCommand('wrkr.explain', 'review:aaa111');
  const st = await until(async () => { const x = await state(); return x.explanation ? x : null; }, 'the explanation');
  assert.equal(st.explanation.id, 'review:aaa111');
  assert.match(st.explanation.text, /Why review:aaa111 matters/);
});

test('Not a problem: asks why, tells the wrkr, and the finding goes; the next check keeps it away', async () => {
  await vscode.commands.executeCommand('wrkr._answer', 'not reachable from user input');
  await vscode.commands.executeCommand('wrkr.dismiss', 'review:aaa111');
  await until(async () => (await state()).findings.every((f) => f.id !== 'review:aaa111'), 'the finding to go');
  const call = calls().filter((c) => c.args[0] === 'dismiss').at(-1);
  assert.deepEqual(call.args, ['dismiss', 'review:aaa111', 'not reachable from user input']);
  assert.equal(vscode.languages.getDiagnostics(uri('src/invites.js')).length, 1);
  const n = checkCalls().length;
  await vscode.commands.executeCommand('wrkr.check');
  const st = await finished(n + 1);
  assert.ok(!st.findings.some((f) => f.id === 'review:aaa111'));
  assert.equal(st.findings.length, 2);
});

test('Fix: shows the proven diff, applies it to the file on Apply, and the finding goes', async () => {
  assert.match(fs.readFileSync(path.join(WS, 'src', 'sync.js'), 'utf8'), /while \(true\)/);
  await vscode.commands.executeCommand('wrkr._answer', 'Apply');
  await vscode.commands.executeCommand('wrkr.fix', 'review:bbb222');
  assert.deepEqual(calls().filter((c) => c.args[0] === 'fix').at(-1).args, ['fix', 'review:bbb222', '--json']);
  assert.match(fs.readFileSync(path.join(WS, 'src', 'sync.js'), 'utf8'), /for \(let i = 0; i < 5; i\+\+\) retry\(\);/);
  assert.ok(!(await state()).findings.some((f) => f.id === 'review:bbb222'));
  assert.equal(vscode.languages.getDiagnostics(uri('src/sync.js')).length, 0);
});

test('Fix answered with "Not now" leaves the file alone', async () => {
  fs.writeFileSync(path.join(WS, 'src', 'sync.js'), 'function sync() {\n  while (true) retry();\n}\nmodule.exports = sync;\n');
  const n = checkCalls().length;
  await vscode.commands.executeCommand('wrkr.check');
  await finished(n + 1);
  assert.ok((await state()).findings.some((f) => f.id === 'review:bbb222'));
  await vscode.commands.executeCommand('wrkr._answer', 'Not now');
  await vscode.commands.executeCommand('wrkr.fix', 'review:bbb222');
  assert.match(fs.readFileSync(path.join(WS, 'src', 'sync.js'), 'utf8'), /while \(true\)/);
  assert.ok((await state()).findings.some((f) => f.id === 'review:bbb222'));
});

test('a finding with no patch shows the advice instead and changes nothing', async () => {
  const before = fs.readFileSync(path.join(WS, 'src', 'invites.js'), 'utf8');
  await vscode.commands.executeCommand('wrkr.fix', 'security:ccc333');
  const st = await until(async () => { const x = await state(); return x.explanation?.id === 'security:ccc333' ? x : null; }, 'the advice');
  assert.match(st.explanation.text, /suggestion: the model proposed no code change/);
  assert.equal(fs.readFileSync(path.join(WS, 'src', 'invites.js'), 'utf8'), before);
});

test('the AI source is the user\'s: wrkr.ai is passed as --ai, and the repository policy still wins', async () => {
  await cfg().update('ai', 'key', vscode.ConfigurationTarget.Global);
  let n = checkCalls().length;
  await vscode.commands.executeCommand('wrkr.check');
  const st = await finished(n + 1);
  assert.match(st.error, /ai\.allow only allows agent/);
  assert.deepEqual(checkCalls().at(-1).args.slice(-2), ['--ai', 'key']);
  await cfg().update('ai', 'agent:claude', vscode.ConfigurationTarget.Global);
  n = checkCalls().length;
  await vscode.commands.executeCommand('wrkr.check');
  const ok = await finished(n + 1);
  assert.equal(ok.error, null);
  assert.ok(ok.findings.length > 0);
  assert.deepEqual(checkCalls().at(-1).args.slice(-2), ['--ai', 'agent:claude']);
  await cfg().update('ai', 'auto', vscode.ConfigurationTarget.Global);
});

test('all checks: accessibility findings (no file) are in the panel state, not diagnostics', async () => {
  await cfg().update('checks', ['review', 'security', 'accessibility'], vscode.ConfigurationTarget.Global);
  await cfg().update('url', 'http://localhost:3000', vscode.ConfigurationTarget.Global);
  const n = checkCalls().length;
  await vscode.commands.executeCommand('wrkr.check');
  const st = await finished(n + 1);
  const args = checkCalls().at(-1).args;
  assert.deepEqual(args.slice(0, 4), ['check', '--json', '--checks', 'review,security,accessibility']);
  assert.ok(args.includes('--url') && args.includes('http://localhost:3000'));
  assert.ok(st.findings.find((f) => f.check === 'accessibility').url);
  const all = vscode.languages.getDiagnostics().flatMap(([, d]) => d);
  assert.equal(all.filter((d) => /Settings button/.test(d.message)).length, 0);
});

test('Check this branch passes --base', async () => {
  await cfg().update('base', 'origin/main', vscode.ConfigurationTarget.Global);
  const n = checkCalls().length;
  await vscode.commands.executeCommand('wrkr.checkBranch');
  await finished(n + 1);
  const args = checkCalls().at(-1).args;
  assert.equal(args[args.indexOf('--base') + 1], 'origin/main');
});

test('Clear removes the findings and the diagnostics', async () => {
  await vscode.commands.executeCommand('wrkr.clear');
  assert.equal((await state()).findings.length, 0);
  assert.equal(vscode.languages.getDiagnostics().flatMap(([, d]) => d).filter((d) => d.source === 'the wrkr').length, 0);
});

exports.run = async function run() {
  let failed = 0;
  for (const [name, fn] of tests) {
    try { await fn(); console.log(`  ok   ${name}`); } catch (e) { failed++; console.log(`  FAIL ${name}\n       ${e.stack ?? e.message}`); }
  }
  console.log(`\n${tests.length - failed}/${tests.length} passed in the extension host`);
  if (failed) throw new Error(`${failed} extension host test(s) failed`);
};

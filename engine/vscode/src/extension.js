'use strict';
const vscode = require('vscode');
const path = require('node:path');
const fs = require('node:fs');
const model = require('./model');
const cli = require('./cli');
const { PanelHost, SidebarView } = require('./panel');

const SOURCE = 'the wrkr';
const CODE_AREAS = ['review', 'security', 'verify'];
// Prompts go through ui so the extension-host test can answer them (only when WRKR_VSCODE_TEST is set).
const answers = process.env.WRKR_VSCODE_TEST ? [] : null;
const ui = {
  input: (o) => (answers ? Promise.resolve(answers.shift()) : vscode.window.showInputBox(o)),
  choose: (msg, ...items) => (answers ? Promise.resolve(answers.shift()) : vscode.window.showInformationMessage(msg, { modal: false }, ...items)),
};
const LEVEL = { error: vscode.DiagnosticSeverity.Error, warning: vscode.DiagnosticSeverity.Warning, information: vscode.DiagnosticSeverity.Information, hint: vscode.DiagnosticSeverity.Hint };

function activate(context) {
  const out = vscode.window.createOutputChannel('the wrkr');
  const diagnostics = vscode.languages.createDiagnosticCollection('wrkr');
  const status = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 50);
  status.command = 'wrkr.openPanel';

  /** The one state: what the panel draws and the diagnostics come from. */
  const s = { findings: [], runs: [], ai: null, running: false, error: null, ranAt: null, selectedId: null, busy: null, explanation: null, repo: null, root: null };
  const lensChanged = new vscode.EventEmitter();
  let abort = null;

  const host = new PanelHost(context.extensionUri, () => ({ ...s, findings: s.findings }), onPanelMessage);

  const cfg = () => vscode.workspace.getConfiguration('wrkr');
  const find = (id) => s.findings.find((f) => f.id === id);
  const findN = (n) => s.findings.find((f) => f.n === n);

  function rootFolder() {
    const ed = vscode.window.activeTextEditor?.document.uri;
    const f = (ed && vscode.workspace.getWorkspaceFolder(ed)) ?? vscode.workspace.workspaceFolders?.[0];
    return f?.uri.fsPath ?? null;
  }

  function refresh() {
    renderDiagnostics();
    status.text = s.running ? '$(sync~spin) the wrkr: checking' : s.ranAt ? `$(${s.findings.length ? 'warning' : 'check'}) the wrkr: ${s.findings.length}` : '$(circle-outline) the wrkr';
    status.tooltip = s.error ?? (s.ai ? `the wrkr. AI: ${s.ai}` : 'the wrkr: check your change');
    status.show();
    lensChanged.fire();
    host.refresh();
  }

  function renderDiagnostics() {
    diagnostics.clear();
    if (!s.root) return;
    for (const [file, list] of model.byFile(s.findings)) {
      const uri = vscode.Uri.file(path.resolve(s.root, file));
      diagnostics.set(uri, list.map((f) => {
        const line = Math.max(0, (f.line ?? 1) - 1);
        const d = new vscode.Diagnostic(new vscode.Range(line, 0, line, 4096), f.message ? `${f.title}: ${f.message}` : f.title, LEVEL[model.diagnosticLevel(f.severity)]);
        d.source = SOURCE;
        d.code = `#${f.n}`;
        return d;
      }));
    }
  }

  // ---- running checks
  async function runCheck({ checks, base = '' }) {
    const root = rootFolder();
    if (!root) { vscode.window.showWarningMessage('the wrkr: open a folder first.'); return; }
    if (s.running) { vscode.window.showInformationMessage('the wrkr: a check is already running.'); return; }
    abort = new AbortController();
    s.running = true; s.error = null; s.root = root; s.repo = path.basename(root);
    refresh();
    try {
      await vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title: `the wrkr: ${checks.join(', ')}${base ? ` against ${base}` : ''}`, cancellable: true }, async (_p, token) => {
        token.onCancellationRequested(() => abort.abort());
        const command = cli.locate({ setting: cfg().get('path'), root });
        const args = model.checkArgs({ checks, base, ai: cfg().get('ai'), url: cfg().get('url'), start: cfg().get('verifyStart') });
        out.appendLine(`$ wrkr ${args.join(' ')}   (in ${root})`);
        const r = await cli.run(command, args, { cwd: root, signal: abort.signal, onStderr: (d) => out.append(d) });
        let parsed;
        try { parsed = model.parseCheck(r.stdout, { root }); } catch (e) { throw r.code === 0 ? e : cli.failure(r); }
        Object.assign(s, { findings: parsed.findings, runs: parsed.runs, ai: parsed.ai, ranAt: Date.now(), selectedId: parsed.findings[0]?.id ?? null, explanation: null });
        const skipped = parsed.runs.filter((x) => x.status === 'skipped' || x.status === 'error');
        for (const x of skipped) out.appendLine(`${x.check}: ${x.note ?? x.headline}`);
        if (skipped.length) vscode.window.showWarningMessage(`the wrkr: ${skipped.map((x) => `${x.check}: ${x.note ?? x.headline}`).join('; ')}`);
      });
    } catch (e) {
      s.error = e.message;
      if (e.message !== 'stopped') vscode.window.showErrorMessage(`the wrkr: ${e.message}`, 'Show output').then((c) => c && out.show(true));
    } finally { s.running = false; abort = null; refresh(); }
  }

  const checksSetting = () => cfg().get('checks') ?? ['review', 'security'];

  async function chooseChecks() {
    const all = [['review', 'Code review'], ['security', 'Security'], ['accessibility', 'Accessibility (needs wrkr.url)'], ['agent-readiness', 'Agent readiness (needs wrkr.url)'], ['verify', 'Test and verify (needs wrkr.verifyStart or wrkr.url)']];
    const picked = await vscode.window.showQuickPick(all.map(([id, label]) => ({ id, label, picked: checksSetting().includes(id) })), { canPickMany: true, title: 'Which checks?' });
    if (picked?.length) await runCheck({ checks: picked.map((p) => p.id) });
  }

  // ---- acting on a finding
  const resolve = (arg) => (typeof arg === 'string' ? find(arg) : typeof arg === 'number' ? findN(arg) : arg?.id ? find(arg.id) : null);

  async function wrkrJson(args, root, { signal } = {}) {
    const command = cli.locate({ setting: cfg().get('path'), root });
    out.appendLine(`$ wrkr ${args.join(' ')}`);
    return cli.run(command, args, { cwd: root, signal, onStderr: (d) => out.append(d) });
  }

  async function busy(f, title, fn) {
    s.busy = f.id; refresh();
    try { return await vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title, cancellable: false }, fn); }
    catch (e) { vscode.window.showErrorMessage(`the wrkr: ${e.message}`); return null; }
    finally { s.busy = null; refresh(); }
  }

  async function explain(arg) {
    const f = resolve(arg); if (!f) return;
    const r = await busy(f, `the wrkr: explaining “${f.title.slice(0, 50)}”`, () => wrkrJson(['explain', f.id], s.root));
    if (!r) return;
    s.selectedId = f.id;
    s.explanation = { id: f.id, text: (r.code === 2 ? cli.failure(r).message : r.stdout.trim()) || 'No explanation came back.' };
    refresh();
    host.open();
  }

  async function dismiss(arg) {
    const f = resolve(arg); if (!f) return;
    const reason = await ui.input({ title: 'Not a problem here: why?', prompt: 'The wrkr learns this for the repository (.wrkr/learnings.json) and will not raise it again.', placeHolder: 'for example: not reachable from user input', validateInput: (v) => (v.trim().length < 3 ? 'A few words, so the next person knows why.' : null) });
    if (!reason) return;
    const clean = reason.trim().replace(/^-+\s*/, '') || 'not a problem here';
    const r = await busy(f, 'the wrkr: remembering', () => wrkrJson(['dismiss', f.id, clean], s.root));
    if (!r) return;
    if (r.code === 2) { vscode.window.showErrorMessage(`the wrkr: ${cli.failure(r).message}`); return; }
    removeFinding(f.id);
    vscode.window.setStatusBarMessage('the wrkr: noted; it will not be raised again here.', 4000);
  }

  function removeFinding(id) {
    s.findings = s.findings.filter((x) => x.id !== id);
    if (s.selectedId === id) s.selectedId = s.findings[0]?.id ?? null;
    if (s.explanation?.id === id) s.explanation = null;
    refresh();
  }

  async function fix(arg) {
    const f = resolve(arg); if (!f) return;
    if (!CODE_AREAS.includes(f.check)) {
      // Accessibility and agent readiness have their own fixers: the wrkr CLI applies them.
      const r = await busy(f, 'the wrkr: fixing', () => wrkrJson(['fix', f.id, '--apply'], s.root));
      if (!r) return;
      const text = (r.code === 2 ? cli.failure(r).message : r.stdout.trim()) || 'done';
      s.explanation = { id: f.id, text }; s.selectedId = f.id; refresh(); host.open();
      return;
    }
    const r = await busy(f, `the wrkr: writing and proving a fix for “${f.title.slice(0, 50)}”`, () => wrkrJson(['fix', f.id, '--json'], s.root));
    if (!r) return;
    const doc = cli.parseFix(r.stdout);
    if (!doc) { vscode.window.showErrorMessage(`the wrkr: ${cli.failure(r).message}`); return; }
    const fx = doc.fixes.find((x) => x.diff) ?? doc.fixes[0];
    if (!fx || !fx.diff) {
      s.explanation = { id: f.id, text: `${fx?.label ?? 'No fix'}${fx?.why ? `: ${fx.why}` : ''}\n\n${fx?.explanation ?? ''}`.trim() };
      s.selectedId = f.id; refresh(); host.open();
      vscode.window.showInformationMessage(`the wrkr: no patch for this one (${fx?.why ?? fx?.label ?? 'no AI is set up'}). The advice is in the panel.`);
      return;
    }
    const preview = await vscode.workspace.openTextDocument({ language: 'diff', content: `# ${fx.title}\n# ${fx.label}${fx.why ? `: ${fx.why}` : ''}\n\n${fx.diff}` });
    await vscode.window.showTextDocument(preview, { viewColumn: vscode.ViewColumn.Beside, preserveFocus: true, preview: true });
    const pick = await ui.choose(`${fx.title} (${fx.label}). Apply this change to your files?`, 'Apply', 'Not now');
    if (pick !== 'Apply') return;
    const dirty = vscode.workspace.textDocuments.filter((d) => d.isDirty && cli.filesOf(fx.diff).some((rel) => path.resolve(s.root, rel) === d.uri.fsPath));
    if (dirty.length) { vscode.window.showWarningMessage(`the wrkr: save or revert ${path.basename(dirty[0].uri.fsPath)} first, then apply again.`); return; }
    const a = await cli.applyPatch(s.root, fx.diff);
    if (!a.ok) { vscode.window.showErrorMessage(`the wrkr: could not apply: ${a.why}`); return; }
    removeFinding(f.id);
    vscode.window.showInformationMessage(`the wrkr: applied to ${a.files.join(', ')}. Run the check again to confirm.`);
  }

  // ---- panel messages
  async function onPanelMessage(m) {
    switch (m?.type) {
      case 'select': s.selectedId = String(m.id); s.explanation = s.explanation?.id === m.id ? s.explanation : null; { const f = find(m.id); if (f?.file) reveal(f, true); } refresh(); break;
      case 'open': { const f = find(m.id); if (f) reveal(f); break; }
      case 'fix': return fix(String(m.id));
      case 'explain': return explain(String(m.id));
      case 'dismiss': return dismiss(String(m.id));
      case 'check': return vscode.commands.executeCommand('wrkr.check');
      case 'checkBranch': return vscode.commands.executeCommand('wrkr.checkBranch');
      default: break;
    }
  }

  async function reveal(f, keepFocus = false) {
    if (!f.file || !s.root) return;
    const uri = vscode.Uri.file(path.resolve(s.root, f.file));
    if (!fs.existsSync(uri.fsPath)) return;
    const line = Math.max(0, (f.line ?? 1) - 1);
    const ed = await vscode.window.showTextDocument(uri, { viewColumn: vscode.ViewColumn.One, preserveFocus: keepFocus, preview: true });
    ed.selection = new vscode.Selection(line, 0, line, 0);
    ed.revealRange(new vscode.Range(line, 0, line, 0), vscode.TextEditorRevealType.InCenterIfOutsideViewport);
  }

  // ---- CodeLens and quick fixes
  const lens = {
    onDidChangeCodeLenses: lensChanged.event,
    provideCodeLenses(doc) {
      if (!cfg().get('showCodeLens') || !s.root) return [];
      const rel = path.relative(s.root, doc.uri.fsPath).replace(/\\/g, '/');
      const out2 = [];
      for (const f of s.findings) {
        if (f.file !== rel) continue;
        const line = Math.min(Math.max(0, (f.line ?? 1) - 1), Math.max(0, doc.lineCount - 1));
        const r = new vscode.Range(line, 0, line, 0);
        const title = f.title.length > 70 ? `${f.title.slice(0, 69)}…` : f.title;
        out2.push(new vscode.CodeLens(r, { title: `the wrkr (${f.severity}): ${title}`, command: 'wrkr.explain', arguments: [f.id], tooltip: 'Explain' }));
        out2.push(new vscode.CodeLens(r, { title: 'Fix', command: 'wrkr.fix', arguments: [f.id] }));
        out2.push(new vscode.CodeLens(r, { title: 'Explain', command: 'wrkr.explain', arguments: [f.id] }));
        out2.push(new vscode.CodeLens(r, { title: 'Not a problem', command: 'wrkr.dismiss', arguments: [f.id] }));
      }
      return out2;
    },
  };

  const actions = {
    provideCodeActions(_doc, _range, ctx) {
      const acts = [];
      for (const d of ctx.diagnostics) {
        if (d.source !== SOURCE) continue;
        const n = Number(String(d.code?.value ?? d.code).replace('#', ''));
        const f = findN(n); if (!f) continue;
        const mk = (title, command, kind) => { const a = new vscode.CodeAction(title, kind); a.command = { title, command, arguments: [f.id] }; a.diagnostics = [d]; return a; };
        acts.push(Object.assign(mk(`the wrkr: fix “${f.title.slice(0, 50)}”`, 'wrkr.fix', vscode.CodeActionKind.QuickFix), { isPreferred: false }));
        acts.push(mk('the wrkr: explain this', 'wrkr.explain', vscode.CodeActionKind.QuickFix));
        acts.push(mk('the wrkr: not a problem', 'wrkr.dismiss', vscode.CodeActionKind.QuickFix));
      }
      return acts;
    },
  };

  // ---- commands
  const reg = (id, fn) => context.subscriptions.push(vscode.commands.registerCommand(id, fn));
  reg('wrkr.check', () => runCheck({ checks: checksSetting() }));
  reg('wrkr.checkBranch', async () => {
    const base = cfg().get('base') || (await ui.input({ title: 'Compare with which branch?', value: 'origin/main', prompt: 'Set wrkr.base to stop being asked.' }));
    if (base) await runCheck({ checks: checksSetting(), base });
  });
  reg('wrkr.checkChoose', chooseChecks);
  reg('wrkr.openPanel', () => host.open());
  reg('wrkr.fix', fix);
  reg('wrkr.explain', explain);
  reg('wrkr.dismiss', dismiss);
  reg('wrkr.clear', () => { Object.assign(s, { findings: [], runs: [], ranAt: null, selectedId: null, explanation: null, error: null }); refresh(); });
  reg('wrkr.showOutput', () => out.show(true));
  reg('wrkr.showAi', async () => {
    const root = rootFolder(); if (!root) return;
    try {
      const r = await wrkrJson(['--json'], root);
      const doc = JSON.parse(r.stdout);
      vscode.window.showInformationMessage(`the wrkr: AI: ${doc.ai?.label ?? 'none'}. Which sources are allowed comes from ai.allow in .wrkr.yml (and your organisation).`);
    } catch (e) { vscode.window.showErrorMessage(`the wrkr: ${e.message}`); }
  });
  if (answers) {
    // Only in the extension-host test: read the state, and queue answers for the prompts.
    reg('wrkr._state', () => JSON.parse(JSON.stringify({ findings: s.findings, runs: s.runs, ai: s.ai, ranAt: s.ranAt, running: s.running, error: s.error, selectedId: s.selectedId, explanation: s.explanation })));
    reg('wrkr._answer', (...a) => { answers.push(...a); });
  }

  context.subscriptions.push(
    out, diagnostics, status, lensChanged,
    vscode.languages.registerCodeLensProvider({ scheme: 'file' }, lens),
    vscode.languages.registerCodeActionsProvider({ scheme: 'file' }, actions, { providedCodeActionKinds: [vscode.CodeActionKind.QuickFix] }),
    vscode.window.registerWebviewViewProvider('wrkr.findings', new SidebarView(host), { webviewOptions: { retainContextWhenHidden: true } }),
    { dispose: () => abort?.abort() },
  );
  refresh();
}

function deactivate() {}
module.exports = { activate, deactivate };

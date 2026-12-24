'use strict';
// Starts the installed VS Code (no download: set VSCODE_EXE, or it looks in the usual places) with
// this extension loaded, a throwaway git folder as the workspace and the fake wrkr as `wrkr.path`,
// and runs test/host/suite.js inside the extension host.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { runTests, downloadAndUnzipVSCode } = require('@vscode/test-electron');

function exe() {
  if (process.env.VSCODE_EXE) return process.env.VSCODE_EXE;
  return [
    path.join(process.env.LOCALAPPDATA ?? '', 'Programs', 'Microsoft VS Code', 'Code.exe'),
    'C:\\Program Files\\Microsoft VS Code\\Code.exe',
    '/usr/share/code/code', '/usr/bin/code', '/Applications/Visual Studio Code.app/Contents/MacOS/Electron',
  ].find((p) => p && fs.existsSync(p)) ?? null;
}

(async () => {
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'wrkr-host-'));
  const ws = path.join(work, 'project');
  fs.mkdirSync(path.join(ws, 'src'), { recursive: true });
  execFileSync('git', ['init', '-q'], { cwd: ws });
  fs.writeFileSync(path.join(ws, 'src', 'invites.js'), 'const db = require("./db");\nfunction use(token) {\n  redeem(token);\n  return 1;\n  db.query("select " + req.query.id);\n}\n');
  fs.writeFileSync(path.join(ws, 'src', 'sync.js'), 'function sync() {\n  while (true) retry();\n}\nmodule.exports = sync;\n');
  const userData = path.join(work, 'user-data');
  fs.mkdirSync(path.join(userData, 'User'), { recursive: true });
  fs.writeFileSync(path.join(userData, 'User', 'settings.json'), JSON.stringify({
    'wrkr.path': path.resolve(__dirname, '..', 'fixtures', 'fake-wrkr.js'),
    'telemetry.telemetryLevel': 'off', 'update.mode': 'none', 'workbench.startupEditor': 'none',
  }));
  const log = path.join(work, 'fake.log');
  let vscodeExecutablePath = exe();
  if (!vscodeExecutablePath) {
    console.error('No VS Code found; downloading one (set VSCODE_EXE to use yours).');
    vscodeExecutablePath = await downloadAndUnzipVSCode();
  }
  try {
    await runTests({
      vscodeExecutablePath,
      extensionDevelopmentPath: path.resolve(__dirname, '..', '..'),
      extensionTestsPath: path.resolve(__dirname, 'suite.js'),
      extensionTestsEnv: { WRKR_VSCODE_TEST: '1', WRKR_FAKE_LOG: log, WRKR_FAKE_POLICY: 'agent-only', WRKR_TEST_WORKSPACE: ws },
      launchArgs: [ws, '--disable-extensions', '--disable-workspace-trust', '--disable-gpu', '--skip-welcome', '--skip-release-notes', `--user-data-dir=${userData}`, `--extensions-dir=${path.join(work, 'ext')}`],
    });
  } catch (e) {
    console.error('Extension host tests failed:', e.message);
    process.exitCode = 1;
  }
})();

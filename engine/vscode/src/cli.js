'use strict';
// Runs the `wrkr` command. No vscode import. Never uses a shell: the arguments (a dismiss reason
// is free text) go to the process as they are.
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const { WrkrError } = require('./model');

/** Where `wrkr` is: the setting, this folder's node_modules/.bin, then PATH. */
function locate({ setting = '', root, env = process.env, platform = process.platform } = {}) {
  const candidates = [];
  if (setting) candidates.push(path.isAbsolute(setting) || !root ? setting : path.resolve(root, setting));
  else {
    if (root) for (const n of platform === 'win32' ? ['wrkr.cmd', 'wrkr'] : ['wrkr']) candidates.push(path.join(root, 'node_modules', '.bin', n));
    for (const dir of String(env.PATH ?? env.Path ?? '').split(path.delimiter).filter(Boolean)) {
      for (const n of platform === 'win32' ? ['wrkr.cmd', 'wrkr.exe', 'wrkr'] : ['wrkr']) candidates.push(path.join(dir, n));
    }
  }
  for (const c of candidates) if (isFile(c)) return toCommand(c, platform);
  throw new WrkrError(setting
    ? `wrkr.path points to ${setting}, which is not there`
    : 'the wrkr command is not installed here. Run: npm i -g thewrkr (or npm i -D thewrkr in this folder), or set wrkr.path.');
}

function isFile(p) { try { return fs.statSync(p).isFile(); } catch { return false; } }

/**
 * A .js file runs with node. An npm shim on Windows (wrkr.cmd) is read for the script it starts,
 * so that it can be run without a shell.
 */
function toCommand(file, platform) {
  if (/\.(c|m)?js$/i.test(file)) return { cmd: 'node', prefix: [file] };
  if (platform === 'win32' && /\.cmd$/i.test(file)) {
    const text = fs.readFileSync(file, 'utf8');
    const m = text.match(/"%dp0%\\([^"]+\.js)"/i) ?? text.match(/"%~dp0\\([^"]+\.js)"/i);
    if (m) return { cmd: 'node', prefix: [path.resolve(path.dirname(file), m[1])] };
    throw new WrkrError(`could not work out what ${file} starts; set wrkr.path to the wrkr CLI's cli/wrkr.js`);
  }
  return { cmd: file, prefix: [] };
}

/**
 * Runs wrkr with args. Resolves { code, stdout, stderr }; rejects on a spawn error or a timeout.
 * `signal` (an AbortSignal) stops it.
 */
function run(command, args, { cwd, env = process.env, signal, timeoutMs = 20 * 60 * 1000, onStderr } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(command.cmd, [...command.prefix, ...args], { cwd, env: { ...env, NO_COLOR: '1', WRKR_EDITOR: 'vscode' }, windowsHide: true, shell: false });
    let stdout = ''; let stderr = ''; let done = false;
    const finish = (fn, v) => { if (done) return; done = true; clearTimeout(timer); signal?.removeEventListener?.('abort', abort); fn(v); };
    const abort = () => { child.kill(); finish(reject, new WrkrError('stopped')); };
    const timer = setTimeout(() => { child.kill(); finish(reject, new WrkrError(`the wrkr did not finish in ${Math.round(timeoutMs / 60000)} minutes`)); }, timeoutMs);
    if (signal) { if (signal.aborted) return abort(); signal.addEventListener('abort', abort); }
    child.stdout.setEncoding('utf8'); child.stderr.setEncoding('utf8');
    child.stdout.on('data', (d) => { stdout += d; });
    child.stderr.on('data', (d) => { stderr += d; onStderr?.(d); });
    child.on('error', (e) => finish(reject, new WrkrError(`could not start the wrkr: ${e.message}`)));
    child.on('close', (code) => finish(resolve, { code: code ?? 2, stdout, stderr }));
  });
}

/** Exit 0 and 1 are results; 2 (could not run) is an error whose message is on stderr. */
function failure(r) {
  const msg = r.stderr.trim().split('\n').filter(Boolean).slice(-3).join(' ') || `the wrkr exited with code ${r.code}`;
  return new WrkrError(msg, { exitCode: r.code, stderr: r.stderr });
}

/** `wrkr fix <id> --json` → the fix proposals; each has { id, title, label, why, explanation, diff }. */
function parseFix(stdout) {
  let doc;
  try { doc = JSON.parse(stdout); } catch { return null; }
  return Array.isArray(doc?.fixes) ? doc : null;
}

/** Applies a unified diff (git apply format, paths `a/x` `b/x`) in root. Checks first. */
async function applyPatch(root, diff, { signal } = {}) {
  const git = { cmd: 'git', prefix: [] };
  const file = path.join(require('node:os').tmpdir(), `wrkr-vscode-${process.pid}-${Date.now()}.patch`);
  fs.writeFileSync(file, diff.endsWith('\n') ? diff : `${diff}\n`);
  try {
    const args = ['-C', root, 'apply', '--whitespace=nowarn', '-p1'];
    const check = await run(git, [...args, '--check', file], { cwd: root, signal, timeoutMs: 60000 });
    if (check.code !== 0) return { ok: false, why: check.stderr.trim().split('\n')[0] || 'the patch does not apply to the files as they are now' };
    const r = await run(git, [...args, file], { cwd: root, signal, timeoutMs: 60000 });
    return r.code === 0 ? { ok: true, files: filesOf(diff) } : { ok: false, why: r.stderr.trim().split('\n')[0] };
  } finally { try { fs.unlinkSync(file); } catch { /* ignore */ } }
}

function filesOf(diff) {
  const out = [];
  for (const m of diff.matchAll(/^\+\+\+ b\/(.+)$/gm)) out.push(m[1]);
  return out;
}

module.exports = { locate, run, failure, parseFix, applyPatch, filesOf };

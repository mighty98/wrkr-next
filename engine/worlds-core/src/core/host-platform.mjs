import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

// Host (never guest) OS facts. Windows protects private state by ACL and reports
// every regular file as 0o666/0o777 with uid 0, so POSIX bit and owner checks
// only carry meaning where the platform actually maintains them.
export const privateMode = stat => process.platform === 'win32' || (stat.mode & 0o077) === 0;
export const writeProtectedMode = stat => process.platform === 'win32' || (stat.mode & 0o022) === 0;
export const ownedByCurrentUser = stat => typeof process.getuid !== 'function' || stat.uid === process.getuid();

// Working-tree bytes must equal the committed blobs on every host; a system
// core.autocrlf=true (Git for Windows default) would otherwise rewrite LF to CRLF.
export const GIT_BYTE_EXACT = Object.freeze(['-c', 'core.autocrlf=false', '-c', 'core.eol=lf']);

// Git for Windows refuses paths beyond MAX_PATH (260) unless core.longpaths is
// set, and Worlds-owned checkouts sit deep under content-addressed stores.
// Pass it to every host git command in such a checkout; POSIX has no limit.
export const GIT_LONG_PATHS = Object.freeze(process.platform === 'win32' ? ['-c', 'core.longpaths=true'] : []);

// Directory name of a sha256-hex content-addressed store entry. Windows keeps
// 128 bits (32 hex) so nested checkouts stay inside path limits; the durable
// identifier recorded in manifests and receipts is always the full digest.
// POSIX keeps the full digest, so its existing layout is unchanged.
export const hostStoreName = hex => process.platform === 'win32' ? hex.slice(0, 32) : hex;

// Host archive extractor. On Windows a PATH `tar` is often MSYS/Git-Bash GNU tar,
// which parses `C:\...` as a remote `host:path` and fails; the system bsdtar
// (System32\tar.exe, shipped since Windows 10 1803) takes drive paths natively.
let tar;
export function hostTar() {
  if (tar) return tar;
  if (process.platform !== 'win32') return tar = 'tar';
  const system = path.win32.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'tar.exe');
  if (!fs.existsSync(system)) throw new Error('Windows host extraction requires the system bsdtar (%SystemRoot%\\System32\\tar.exe)');
  return tar = system;
}

// The Windows Store `python3` alias exists on PATH but exits 9009, so a name
// alone is not an interpreter. Returns the argv prefix of the first one that runs.
let python;
export function pythonCommand() {
  if (python) return python;
  for (const argv of [['python3'], ['python'], ['py', '-3']]) {
    const probe = spawnSync(argv[0], [...argv.slice(1), '--version'], { stdio: 'ignore', windowsHide: true, timeout: 10000 });
    if (probe.status === 0) return python = Object.freeze(argv);
  }
  throw new Error('A Python 3 interpreter is required on PATH (python3, python, or py -3)');
}

// Child env reduced to PATH still needs these on Windows: without SystemRoot
// sockets/crypto fail, without the profile dirs the docker CLI loses its contexts.
const WINDOWS_ENV = ['SystemRoot', 'TEMP', 'TMP', 'PATHEXT', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA'];
export function hostBaseEnv(PATH = process.env.PATH ?? '') {
  const env = { PATH };
  if (process.platform === 'win32') for (const name of WINDOWS_ENV) if (process.env[name] !== undefined) env[name] = process.env[name];
  return env;
}

// Kills a detached child and its descendants. POSIX signals the process group;
// Windows has no groups, so taskkill walks the tree.
export function killProcessTree(pid, signal = 'SIGKILL') {
  if (process.platform !== 'win32') return void process.kill(-pid, signal);
  const result = spawnSync('taskkill', ['/T', '/F', '/PID', String(pid)], { stdio: 'ignore', windowsHide: true });
  // taskkill exits 128 when the PID is gone; surface it as process.kill would.
  if (result.status === 128) throw Object.assign(new Error('Process ' + pid + ' not found'), { code: 'ESRCH' });
  if (result.status !== 0) throw result.error ?? new Error('taskkill failed for process ' + pid + ' (' + result.status + ')');
}

// Durable rename publication fsyncs the parent directory on POSIX. Windows
// cannot flush a directory handle (fsync is EPERM) and NTFS journals the rename
// itself, so there is nothing further to make durable there.
export function syncDirectory(directory) {
  if (process.platform === 'win32') return;
  const fd = fs.openSync(directory, 'r');
  try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
}
export async function syncDirectoryAsync(directory) {
  if (process.platform === 'win32') return;
  const handle = await fs.promises.open(directory, 'r');
  try { await handle.sync(); } finally { await handle.close(); }
}

// What an app keeps, and where. Both versions must begin with the same data and never write into the same place, and
// never into the user's own: verify presses every button, Delete too, twice.
//
//   carry(root, dirs)    what git ignores and the app may need (settings, a database file, uploads) goes into each copy
//   settled(dir, data)   remember a copy as it is once its app answers; the function given back makes it so again
//   shared(a, b)         the servers both versions talk to, a database or a queue: one place that cannot be kept apart
//
// What installs put there is not data: packages are linked (git.js), caches are left out, and what is too big to copy is
// said. A folder git ignores that holds code was made by a tool from the sources, those of the change: neither version
// gets it, unless the app does not come up without; then both get the same, and that is said.
import { spawn, spawnSync } from 'node:child_process';
import { constants, copyFileSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, readlinkSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { parseEnv } from 'node:util';
import { treeOf } from '../../engine/processes.js';

const MOST = 1 << 28;   // bytes carried into each copy
const CODE = /\.([cm]?[jt]sx?|css|html?|map|wasm|pyc|class)$/i;

const names = (d) => { try { return readdirSync(d); } catch { return []; } };
const kind = (p) => { try { const s = lstatSync(p); return s.isSymbolicLink() ? 'link' : s.isDirectory() ? 'dir' : s.isFile() ? 'file' : 'other'; } catch { return null; } };
/** Packages, by what their tools leave there; a cache, by the tag its own convention gives it (bford.info/cachedir). */
const installed = (p, name) => name === 'node_modules' || existsSync(join(p, 'pyvenv.cfg')) || existsSync(join(p, 'composer/installed.json')) || existsSync(join(p, 'bundle/ruby'));
const cache = (p) => existsSync(join(p, 'CACHEDIR.TAG'));

const theirs = (p) => p && !/^(\.git|\.wrkr|wrkr-report)(\/|$)/.test(p);
/** What git ignores in a folder, outermost first: ['.env', 'data/']. */
function ignored(root) {
  const r = spawnSync('git', ['-c', 'core.quotepath=off', 'ls-files', '-o', '-i', '--exclude-standard', '--directory', '-z'], { cwd: root, encoding: 'utf8', windowsHide: true, maxBuffer: 1 << 28 });
  return (r.stdout ?? '').split('\0').filter(theirs).map((p) => p.replace(/\/$/, ''));
}

/** The files of a tree that are data: [{ path, size, at }], and what is only to be linked: folders of packages. */
function filesOf(root, top) {
  const files = [], links = [];
  const look = (path) => {
    const p = join(root, path), k = kind(p);
    if (k === 'file') { const s = statSync(p); files.push({ path, size: s.size, at: s.mtimeMs }); } else if (k === 'dir') {
      if (installed(p, path.split('/').pop())) { if (!/(^|\/)node_modules$/.test(path)) links.push(path); return; }
      if (cache(p)) return;
      for (const n of names(p)) look(`${path}/${n}`);
    }
  };
  look(top);
  return { files, links };
}

// (Where the file system can share blocks until one side writes, a copy costs nothing.)
const copy = (from, to) => { mkdirSync(dirname(to), { recursive: true }); copyFileSync(from, to, constants.COPYFILE_FICLONE); };

/** The settings files of a folder. */
export const settingsIn = (d) => names(d).filter((f) => /^\.env(\.|$)/.test(f) && !/example|sample|template/.test(f)).map((f) => join(d, f));
const inside = (of, p) => { const r = relative(of, p); return !r.startsWith('..') && !isAbsolute(r); };
/** `text` with every mention of the folder `root` turned into `dir`, however its path is written. */
export const moved = (text, root, dir) => [[/\\/g, '\\\\'], [/\\/g, '/'], [/$^/, '']].reduce((t, [was, now]) => t.replaceAll(root.replace(was, now), dir.replace(was, now)), text);

/**
 * The settings of a copy lead into the copy: what they say of the project's own folder is said of the copy, and a file
 * they name outside the project is copied as well and named there. Gives the names of those that lead to a folder
 * outside, which stays one place for both.
 */
function pointed(root, dir, homes) {
  const outside = [];
  for (const f of new Set(homes.flatMap((h) => settingsIn(join(dir, h))))) {
    let text = moved(readFileSync(f, 'utf8'), root, dir);
    for (const [name, value] of Object.entries(parseEnv(text))) {
      const path = value.replace(/^(file|sqlite\d?):(\/\/(?=\/))?/, '').replace(/^\/(?=[A-Za-z]:)/, '').split('?')[0];
      if (!/[\\/]/.test(path) || /^\w+:\/\//.test(path)) continue;
      const at = resolve(dirname(f), path), there = isAbsolute(path) ? at : resolve(root, relative(dir, dirname(f)), path);
      if (inside(dir, at) || inside(root, there)) continue;
      // (the root of the disk is no place to keep things: `/` is where the pages of the app begin)
      if (kind(there) === 'dir' && dirname(there) !== there) outside.push(name);
      if (kind(there) !== 'file' || statSync(there).size > MOST) continue;
      const to = join(dir, '.wrkr', 'kept', basename(there));
      if (!existsSync(to)) for (const end of ['', '-wal', '-journal']) if (kind(there + end) === 'file') copy(there + end, to + end);   // what a database has not yet put into its file lies beside it
      text = text.replaceAll(path, to.replace(/\\/g, '/'));
    }
    if (text !== readFileSync(f, 'utf8')) writeFileSync(f, text);
  }
  return outside;
}

/**
 * Put what git ignores and an app may need into copies of the project, the smallest things first. homes: the folders in
 * it that hold settings. { carried: paths, made: folders of code left out, left: [{ path, size }] too big, outside:
 * settings that lead to a folder elsewhere, back(dir, path): one of them once more, give(): the code that was made too }.
 */
export function carry(root, dirs, homes = ['.']) {
  const parts = ignored(root).map((top) => ({ top, ...filesOf(root, top) })).map((x) => ({ ...x, size: x.files.reduce((n, f) => n + f.size, 0) })).sort((a, b) => a.size - b.size);
  const carried = [], left = [], isMade = (x) => kind(join(root, x.top)) === 'dir' && x.files.some((f) => CODE.test(f.path));
  let size = 0;
  const put = (x) => {
    for (const l of x.links) for (const d of dirs) { const to = join(d, l); if (!existsSync(to)) { mkdirSync(dirname(to), { recursive: true }); try { symlinkSync(join(root, l), to, 'junction'); } catch { /* cannot be linked here */ } } }
    if (!x.files.length) return;
    if (size + x.size > MOST) { left.push({ path: x.top, size: x.size }); return; }
    size += x.size;
    // (One that somebody holds shut, or that went away meanwhile, is not there for either.)
    for (const f of x.files) try { for (const d of dirs) copy(join(root, f.path), join(d, f.path)); carried.push(f.path); } catch { for (const d of dirs) rmSync(join(d, f.path), { force: true }); }
  };
  const made = parts.filter(isMade);
  parts.filter((x) => !isMade(x)).forEach(put);
  const point = () => [...new Set(dirs.flatMap((d) => pointed(root, d, homes)))];
  return { carried, left, made: made.map((x) => x.top), outside: point(), back(dir, path) { copy(join(root, path), join(dir, path)); pointed(root, dir, homes); }, give() { made.forEach(put); point(); } };
}

/**
 * Remember what a copy keeps outside git, now that its app answers. The function given back makes it so again, for an
 * app that has been stopped: what was carried into it comes from the project once more, what came since goes.
 */
export async function settled(dir, { carried, back }) {
  const now = async () => new Map((await asked('git', ['-c', 'core.quotepath=off', 'ls-files', '-o', '--directory', '-z'], { cwd: dir })).split('\0').filter(theirs).map((p) => p.replace(/\/$/, '')).flatMap((top) => filesOf(dir, top).files).map((f) => [f.path, f])), was = await now(), given = new Set(carried);
  // (What its settings named outside the project was copied to a place git is never asked about.)
  const kept = join(dir, '.wrkr', 'kept'), begin = names(kept).map((n) => [n, readFileSync(join(kept, n))]);
  return async () => {
    for (const [path, f] of await now()) {
      const w = was.get(path);
      if (w && w.size === f.size && w.at === f.at) continue;
      try { if (given.has(path)) back(dir, path); else rmSync(join(dir, path), { force: true, maxRetries: 5, retryDelay: 200 }); } catch { /* still open: as it is */ }
    }
    for (const path of given) if (!existsSync(join(dir, path))) try { back(dir, path); } catch { /* gone from the project too */ }
    for (const n of names(kept)) if (!begin.some(([b]) => b === n)) rmSync(join(kept, n), { force: true });
    for (const [n, bytes] of begin) writeFileSync(join(kept, n), bytes);
  };
}

// ---- who talks to whom ----
const LOOKING = 60;   // seconds that a program of the system has to say who is connected to what; it takes less than one
/** What a program answers. One that is not there, or has not answered when its `seconds` are over (then it is ended), is an error: nothing is known then. */
export const asked = (cmd, args, { cwd, seconds } = {}) => new Promise((ok, no) => {
  let out = '';
  const p = spawn(cmd, args, { cwd, windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] }), over = seconds && setTimeout(() => { p.kill('SIGKILL'); no(new Error(`${cmd} did not answer in ${seconds} s`)); }, seconds * 1000);
  p.stdout.on('data', (b) => { out += b; });
  p.on('error', (e) => { clearTimeout(over); no(e); });
  p.on('close', () => { clearTimeout(over); ok(out); });
});
const look = (cmd, args) => asked(cmd, args, { seconds: LOOKING });

/** Every process with its parent, every TCP connection, and on Linux the files held open for writing: { procs: [{ pid, up: its parent, since? }], open: [{ pid, port, to, at }], files: [{ pid, path }] }; `to` null: it listens. An error when the system does not say. */
export async function network() {
  const procs = [], open = [], files = [];
  if (process.platform === 'win32') {
    const [list, tcp] = await Promise.all([look('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', "Get-CimInstance Win32_Process -Property ProcessId,ParentProcessId,CreationDate | % { \"$($_.ProcessId) $($_.ParentProcessId) $($_.CreationDate.Ticks)\" }"]), look('netstat', ['-ano'])]);
    for (const l of list.split(/\r?\n/)) { const [a, b, c] = l.split(' '); if (b) procs.push({ pid: +a, up: +b, since: c ? +c : undefined }); }
    // (Its words for the states are in the language of the computer: who listens has nobody at the other end.)
    for (const l of tcp.split(/\r?\n/)) { const m = /^\s*TCP\s+\S*:(\d+)\s+\[?(.*?)(?:%\d+)?\]?:(\d+)\s+\S+\s+(\d+)\s*$/.exec(l); if (m && +m[4]) open.push({ pid: +m[4], port: +m[1], to: +m[3] ? m[2] : null, at: +m[3] }); }
  } else if (existsSync('/proc/net/tcp')) {
    const inodes = new Map(), address = (h) => (h.length === 8 ? h.match(/../g).reverse().map((x) => parseInt(x, 16)).join('.') : /^0{16}0000ffff/i.test(h) || /^0{16}FFFF0000/i.test(h) ? h.slice(24).match(/../g).reverse().map((x) => parseInt(x, 16)).join('.') : /^0{24}01000000$/.test(h) ? '::1' : h.match(/.{8}/g).map((w) => w.match(/../g).reverse().join('')).join('').match(/.{4}/g).join(':'));
    for (const f of ['tcp', 'tcp6']) for (const l of (() => { try { return readFileSync(`/proc/net/${f}`, 'utf8'); } catch { return ''; } })().split('\n').slice(1)) {
      const [, here, there, state, , , , , , inode] = l.trim().split(/\s+/);
      if (state === '0A' || state === '01') inodes.set(inode, { port: parseInt(here.split(':')[1], 16), to: state === '0A' ? null : address(there.split(':')[0]), at: parseInt(there.split(':')[1], 16) });
    }
    for (const pid of names('/proc').filter((n) => /^\d+$/.test(n))) {
      try { procs.push({ pid: +pid, up: +/^PPid:\s+(\d+)/m.exec(readFileSync(`/proc/${pid}/status`, 'utf8'))[1] }); } catch { continue; }
      for (const fd of names(`/proc/${pid}/fd`)) { 
        let to, how; try { to = readlinkSync(`/proc/${pid}/fd/${fd}`); how = parseInt(/^flags:\s+(\d+)/m.exec(readFileSync(`/proc/${pid}/fdinfo/${fd}`, 'utf8'))[1], 8); } catch { continue; }
        const c = inodes.get(/^socket:\[(\d+)\]$/.exec(to)?.[1]);
        if (c) open.push({ pid: +pid, ...c }); else if ((how & 3) && to.startsWith('/') && !/^\/(dev|proc|sys)\//.test(to) && kind(to) === 'file') files.push({ pid: +pid, path: to });
      }
    }
  } else {
    for (const l of (await look('ps', ['-axo', 'pid=,ppid='])).split('\n')) { const [a, b] = l.trim().split(/\s+/); if (b) procs.push({ pid: +a, up: +b }); }
    let pid = null;
    for (const l of (await look('lsof', ['-nP', '-iTCP', '-sTCP:LISTEN,ESTABLISHED', '-Fpn'])).split('\n')) {
      if (l[0] === 'p') pid = +l.slice(1); else if (l[0] === 'n') { const m = /:(\d+)(?:->\[?(.*?)\]?:(\d+))?$/.exec(l.slice(1)); if (m) open.push({ pid, port: +m[1], to: m[2] ?? null, at: m[3] ? +m[3] : 0 }); }
    }
  }
  return { procs, open, files };
}

const here = (a) => /^(127\.|::1$|::ffff:127\.|0\.0\.0\.0$)/.test(a);
const home = (a) => here(a) || /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|169\.254\.|f[cd][0-9a-f]{2}:|fe80:)/i.test(a);

/**
 * The places that two running apps both use, so that what one writes there the other reads: ['localhost:5432']. A server
 * both have a connection to and neither runs, one that the other runs, or (where the system tells, on Linux) a file both
 * hold open for writing. A web address elsewhere is not among them: a tool may ask for news there, and what a page itself
 * sends to it is held back anyway (outside.js). An error when it is not known. runs: the ports each of them listens on, a Set for each.
 */
export async function shared(...pids) {
  const { procs, open, files } = await network();
  const trees = pids.map((pid) => treeOf(procs, pid));
  const runs = trees.map((t) => new Set(open.filter((c) => c.to === null && t.has(c.pid)).map((c) => c.port)));
  const asks = trees.map((t, i) => new Set(open.filter((c) => c.to !== null && t.has(c.pid) && !runs[i].has(c.port) && !(here(c.to) && runs[i].has(c.at)) && (home(c.to) || ![80, 443].includes(c.at))).map((c) => `${here(c.to) ? 'localhost' : c.to}:${c.at}`)));
  const others = asks.flatMap((s, i) => [...s].filter((x) => runs.some((r, j) => j !== i && x.startsWith('localhost:') && r.has(+x.split(':')[1]))));
  const holds = trees.map((t) => new Set(files.filter((f) => t.has(f.pid)).map((f) => f.path)));
  return Object.assign(pids.length < 2 ? [] : [...new Set([...[...asks[0]].filter((x) => asks.every((s) => s.has(x))), ...others, ...[...holds[0]].filter((x) => holds.every((s) => s.has(x)))])], { runs });
}

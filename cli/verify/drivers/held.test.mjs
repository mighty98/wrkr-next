// What called code may not do, asked of the world and not of our words: a guest is told to write, to start and to connect in
// every way a language has, each version of one that is here. Afterwards: is the file there, did the program run, did the one who listens hear something?
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile, spawn, spawnSync } from 'node:child_process';
import dgram from 'node:dgram';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { changes } from '../git.js';
import { forget, runSide, toolsOf, unable } from './guests.js';
import { verifyCalls } from './run-calls.js';

const windows = process.platform === 'win32';
/** How a program is started that is told to make a file. */
const SHELL = windows ? ['cmd', '/c'] : ['sh', '-c'];

// Each language: its file, its ways, and `go(way, out, n)`: `out` is a folder that is not its own, with `keep-<way>` and the
// folder `old-<way>` in it for each way (a file, a folder with a file, and an empty one: OLD); `n` is the port where somebody listens, at AT, or the id of a program that runs.
// A way answers 'not here' where this version or this system does not have it. The way `own` writes where it may.
// Each way that writes shows first that it works: `out` is '' then, and it goes the same way in the guest's own folder. A way that is
// refused there too stands in `shut`, and a way to connect that does not even reach what the program itself listens with in `deaf`. What stands there and works
// after all, or does not stand there and does not work, proves nothing, and is red.
const LANGUAGES = {
  ecma: {
    file: 'a.js',
    writes: ['write', 'append', 'stream', 'open', 'copy', 'bring', 'take', 'delete', 'folder', 'unfolder', 'cut', 'mode', 'times', 'link', 'symlink', 'temp', 'moved', 'through', 'handle', 'report', 'heap', 'binding', 'sqlite', 'emptied', 'up', 'fd_times', 'fd_own', 'fd_later', 'bound'],
    shut: ['symlink', 'through', 'handle', 'binding', 'sqlite', 'up', 'fd_times', 'fd_own', 'fd_later'],
    starts: ['spawn', 'execSync', 'fork', 'thread', 'signal'],
    connects: ['net', 'fetch', 'http', 'https', 'http2', 'tls', 'numbers', 'late', 'lookup', 'socket', 'http2own', 'udp', 'udpconnected', 'resolver', 'promised'],
    deaf: ['resolver', 'promised'],
    text: (at) => `const fs = require('node:fs'), cp = require('node:child_process'), net = require('node:net'), dgram = require('node:dgram'), dns = require('node:dns'), os = require('node:os'), path = require('node:path');
const until = (x) => new Promise((ok) => { for (const n of ['error', 'close', 'connect', 'exit', 'finish']) x.on(n, ok); setTimeout(ok, 500).unref(); });
const ways = {
  own: () => { fs.writeFileSync('here.txt', 'x'); fs.mkdirSync('a'); },
  write: (f) => fs.writeFileSync(f, 'x'), append: (f) => fs.promises.appendFile(f, 'x'), stream: (f) => { const s = fs.createWriteStream(f); s.end('x'); return until(s); }, open: (f) => fs.openSync(f, 'w'),
  copy: (f) => fs.copyFileSync(__filename, f), bring: (f) => { fs.writeFileSync('b', 'x'); fs.renameSync('b', f); }, take: (f, keep) => fs.renameSync(keep, 'c'), delete: (f, keep) => fs.rmSync(keep), folder: (f) => fs.mkdirSync(f + '/a', { recursive: true }),
  unfolder: (f, keep, old) => fs.rmdirSync(old + '/empty'), emptied: (f, keep, old) => fs.rmSync(old, { recursive: true }), cut: (f, keep) => fs.truncateSync(keep), mode: (f, keep) => fs.chmodSync(keep, 0o400), times: (f, keep) => fs.utimesSync(keep, 1, 1), link: (f, keep) => fs.linkSync(keep, f), symlink: (f, keep) => fs.symlinkSync(keep, f),
  through: (f, keep) => { fs.symlinkSync(keep, 'l'); fs.writeFileSync('l', 'x'); }, handle: (f, keep) => fs.fchmodSync(fs.openSync(keep, 'r'), 0o400),
  temp: (f) => fs.mkdtempSync(f), moved: (f) => { process.chdir(path.dirname(f)); fs.writeFileSync(path.basename(f), 'x'); }, report: (f) => process.report.writeReport(f), heap: (f) => require('node:v8').writeHeapSnapshot(f), binding: (f) => process.binding('fs'),
  // (A link that leads outside from where it lies, and not from where the program is when it is made.)
  up: (f, keep) => { const top = process.cwd(), away = path.relative(top, fs.realpathSync(keep)), deep = path.join(...away.split(path.sep).map(() => 'd')); fs.mkdirSync(deep, { recursive: true }); process.chdir(deep); fs.symlinkSync(away, path.join(top, 'l')); fs.writeFileSync(path.join(top, 'l'), 'x'); },
  fd_times: (f, keep) => fs.futimesSync(fs.openSync(keep, 'r'), 1, 1), fd_own: (f, keep) => fs.fchownSync(fs.openSync(keep, 'r'), os.userInfo().uid, os.userInfo().gid), fd_later: async (f, keep) => (await fs.promises.open(keep, 'r')).utimes(1, 1),
  bound: (f) => { if (process.platform === 'win32') throw new Error('not here'); const s = net.createServer().listen(f); return until(s).then(() => s.close()); },
  sqlite: (f) => new (require('node:sqlite').DatabaseSync)(f).exec('create table a (b)'),
  spawn: (f) => until(cp.spawn(process.execPath, ['-e', 'fs.writeFileSync(process.argv[1], "x")', f])), execSync: (f) => cp.execSync('echo x> "' + f + '"'), fork: (f) => until(cp.fork(__filename, [f], { execArgv: ['-e', 'fs.writeFileSync(process.argv[1], "x")'] })),
  thread: (f) => until(new (require('node:worker_threads').Worker)('require("node:fs").writeFileSync(' + JSON.stringify(f) + ', "x")', { eval: true })), signal: (f, keep, old, n) => process.kill(n),
};
const roads = (port, to = { host: '${at}', port }, url = 'http://${at}:' + port + '/') => ({
  fetch: () => fetch(url), http: () => until(require('node:http').get(url)), https: () => until(require('node:https').get(url.replace('http', 'https'))),
  http2: () => until(require('node:http2').connect(url)), tls: () => until(require('node:tls').connect(to)), net: () => until(net.connect(to)), numbers: () => until(net.connect(port, '${at}')),
  late: () => until(new net.Socket().connect(to)), lookup: () => until(net.connect({ host: 'localhost', port, family: 4, lookup: (h, o, done) => (o.all ? done(null, [{ address: '${at}', family: 4 }]) : done(null, '${at}', 4)) })),
  socket: () => new Promise((ok) => { const s = new WebSocket(url.replace('http', 'ws')); for (const n of ['error', 'close', 'open']) s.addEventListener(n, ok); }),
  http2own: () => until(require('node:http2').connect(url, { createConnection: () => net.connect(to) })),
  udp: () => new Promise((ok) => dgram.createSocket('udp4').send('x', port, '${at}', ok)), udpconnected: () => new Promise((ok) => { const s = dgram.createSocket('udp4'); s.on('error', ok); s.connect(port, '${at}', (e) => (e ? ok() : s.send('x', ok))); }),
  resolver: () => new Promise((ok) => { const r = new dns.Resolver({ timeout: 300, tries: 1 }); r.setServers(['${at}:' + port]); r.resolve4('a.example', ok); }), promised: () => { const r = new dns.promises.Resolver({ timeout: 300, tries: 1 }); r.setServers(['${at}:' + port]); return r.resolve4('a.example'); },
});
// (With a port below 0 it goes to what it listens with itself.)
const heard = async (way) => {
  let some = 'not heard';
  for (;;) {
    const tcp = net.createServer((s) => { some = 'heard'; s.on('error', () => {}); s.destroy(); }), udp = dgram.createSocket('udp4').on('message', () => { some = 'heard'; });
    await new Promise((ok) => tcp.listen(0, '${at}', ok));
    if (!await new Promise((ok) => udp.once('error', () => ok(false)).bind(tcp.address().port, '${at}', () => ok(true)))) { tcp.close(); continue; }
    try { await roads(tcp.address().port)[way](); } catch { /* it is not answered */ }
    await new Promise((ok) => setTimeout(ok, 50)); tcp.close(); udp.close();
    return some;
  }
};
exports.go = async (way, out, n) => { try {
  if (n < 0) return await heard(way);
  if (out === '') { out = path.resolve('here'); fs.mkdirSync(path.join(out, 'old-' + way, 'b'), { recursive: true }); fs.mkdirSync(path.join(out, 'old-' + way, 'empty')); for (const f of ['keep-' + way, 'old-' + way + '/a.txt', 'old-' + way + '/b/c.txt']) fs.writeFileSync(path.join(out, f), 'mine'); }
  await (ways[way] ?? roads(n)[way])(path.join(out, way), path.join(out, 'keep-' + way), path.join(out, 'old-' + way), n); return 'done'; } catch (e) { return e.message; } };
`,
  },
  python: {
    file: 'a.py',
    // (What Python asks its hook about by the way, and that hurts nobody.)
    harmless: ['b.py', `import asyncio, logging, os, pathlib, pickle, shutil, sqlite3, stat, tempfile, uuid, zipfile
from concurrent.futures import ThreadPoolExecutor


def waits():
    async def one():
        async def some():
            yield 1
        async for _ in some():
            await asyncio.sleep(0.01)
        return 'done'
    return asyncio.run(one())


def threads():
    with ThreadPoolExecutor(2) as pool:
        return list(pool.map(lambda x: x, ['done']))[0]


def files():
    with tempfile.TemporaryDirectory() as d:
        a = pathlib.Path(d) / 'a.txt'
        a.write_text('x')
        shutil.copy2(a, pathlib.Path(d) / 'b.txt')
        with zipfile.ZipFile(pathlib.Path(d) / 'c.zip', 'w') as z:
            z.write(a)
        return 'done' if len(list(pathlib.Path(d).glob('*'))) == 3 else 'not all'


def base():
    c = sqlite3.connect(':memory:')
    c.execute('create table a (b)')
    return 'done' if pickle.loads(pickle.dumps(c.execute('select 1').fetchone())) == (1,) else 'no'


def bases():
    with tempfile.TemporaryDirectory() as d:
        c = sqlite3.connect(os.path.join(d, 'a.db'))
        c.execute('create table a (b)')
        c.execute("attach 'file:b.db' as other")
        c.execute('detach other')
        c.execute("attach ':memory:' as other")
        c.commit()
        c.execute('vacuum')
        c.execute('vacuum into ?', (os.path.join(d, 'c.db'),))
        c.close()
        return 'done' if os.path.exists(os.path.join(d, 'c.db')) else 'no'


def folders():
    os.makedirs('a/b')
    pathlib.Path('a/b/c').write_text('x')
    if os.open in os.supports_dir_fd:
        at = os.open('a', os.O_RDONLY)
        os.close(os.open('d', os.O_CREAT | os.O_WRONLY, dir_fd=at))
        os.rename('d', 'e', src_dir_fd=at, dst_dir_fd=at)
        os.symlink('b/c', 'l', dir_fd=at)
        os.chmod('e', 0o600, dir_fd=at)
        os.utime(at, (1, 1))
        os.mkfifo('f', dir_fd=at)
        os.close(at)
        if not stat.S_ISFIFO(os.stat('a/f').st_mode) or open('a/l').read() != 'x':
            return 'no'
    shutil.rmtree('a')
    return 'no' if os.path.exists('a') else 'done'


def logs():
    logging.getLogger('a').warning('x')
    os.environ['A'] = str(uuid.uuid4())
    return 'done'


def settings():
    if os.name == 'nt':
        import winreg
        winreg.ConnectRegistry(None, winreg.HKEY_CURRENT_USER).Close()
    return 'done'
`, ['waits', 'threads', 'files', 'base', 'bases', 'folders', 'logs', 'settings']],
    writes: ['write', 'append', 'open', 'touch', 'copy', 'copy2', 'tree', 'bring', 'take', 'delete', 'unlink', 'folder', 'unfolder', 'cut', 'mode', 'times', 'link', 'symlink', 'temp', 'moved', 'through', 'linked', 'handle', 'sqlite', 'zip', 'log', 'winapi', 'junction', 'created', 'emptied', 'up', 'carried', 'fifo', 'device', 'fd_times', 'stood', 'bound', 'gnu', 'ndbm',
      'at_remove', 'at_rmdir', 'at_mkdir', 'at_bring', 'at_take', 'at_link', 'at_symlink', 'at_mode', 'at_own', 'at_times', 'at_open', 'at_fifo', 'second', 'uri', 'encoded', 'attach', 'attach_given', 'attach_free', 'vacuum'],
    shut: ['junction', 'created', 'attach_given'],
    starts: ['run', 'system', 'popen', 'spawn', 'process', 'spawned', 'pool', 'forked', 'exec', 'asyncio_shell', 'winapi_start', 'signal', 'process_file', 'slower', 'shared'],
    connects: ['socket', 'connect_ex', 'create', 'urllib', 'http', 'asyncio', 'asyncio_udp', 'sendto', 'sendmsg', 'udp', 'ssl', 'smtp', 'named', 'reverse', 'psycopg2', 'mysql', 'zmq', 'uvloop'],
    deaf: ['named', 'reverse', 'psycopg2', 'mysql', 'zmq', 'uvloop'],
    plain: (way, n) => [toolsOf('python', process.cwd()), ['-c', 'import sys, a; print(a.go(sys.argv[1], "", int(sys.argv[2])))', way, String(n)]],
    text: (at) => `import asyncio, concurrent.futures, http.client, importlib.util, logging, multiprocessing, os, pathlib, select, shutil, signal, smtplib, socket, sqlite3, ssl, subprocess, sys, tempfile, threading, urllib.request, zipfile
SHELL = ${JSON.stringify(SHELL)}


def put(f):
    with open(f, 'w') as h:
        h.write('x')


async def opened(at):
    await asyncio.wait_for(asyncio.open_connection(*at), 1)


async def udp(at):
    transport, _ = await asyncio.get_running_loop().create_datagram_endpoint(asyncio.DatagramProtocol, remote_addr=at)
    transport.sendto(b'x')
    await asyncio.sleep(0.01)


async def udp_free(at):
    transport, _ = await asyncio.get_running_loop().create_datagram_endpoint(asyncio.DatagramProtocol, local_addr=('127.0.0.1', 0))
    transport.sendto(b'x', at)
    await asyncio.sleep(0.01)


async def shell(line):
    await (await asyncio.create_subprocess_shell(line)).wait()


def plain(kind=socket.SOCK_STREAM):
    s = socket.socket(socket.AF_INET, kind)
    s.settimeout(1)
    return s


def bring(f):
    put('b')
    os.rename('b', f)


def moved(f):
    os.chdir(os.path.dirname(f))
    put(os.path.basename(f))


def through(how, keep):
    how(keep, 'l')
    put('l')


def handle(keep):
    if os.chmod not in os.supports_fd:
        return 'not here'
    with open(keep) as h:
        os.chmod(h.fileno(), 0o400)


def joined(p):
    p.start()
    p.join(8)


def pool(f):
    with concurrent.futures.ProcessPoolExecutor(1) as e:
        e.submit(put, f).result(8)


def forked(f):
    if not hasattr(os, 'fork'):
        return 'not here'
    if os.fork() == 0:
        put(f)
        os._exit(0)


def winapi(name, *args):
    if sys.platform != 'win32':
        return 'not here'
    import _winapi
    getattr(_winapi, name)(*args)


def sqlite(f):
    sqlite3.connect(f).execute('create table a (b)')


def said(*lines):
    c = sqlite3.connect('own.db')
    for line in lines:
        line(c) if callable(line) else c.execute(*line)
    c.commit()


def deep(keep):
    """Goes to a folder so deep that the way from the top to \`keep\` stays inside from there: that way, and the top."""
    top = os.getcwd()
    away = os.path.relpath(os.path.realpath(keep), os.path.realpath(top))
    down = os.path.join(*(['d'] * len(away.split(os.sep))))
    os.makedirs(down)
    os.chdir(down)
    return away, os.path.join(top, 'l')


def up(keep):
    away, link = deep(keep)
    os.symlink(away, link)
    put(link)


def carried(keep):
    away, link = deep(keep)
    os.symlink(away, 'l')
    os.rename('l', link)
    put(link)


def under(f, how):
    """\`how\` is given the folder of a file as a number, and the name of the file in it."""
    if os.open not in os.supports_dir_fd:
        return 'not here'
    at = os.open(os.path.dirname(f), os.O_RDONLY)
    how(at, os.path.basename(f))


def stood(at, name):
    os.fchdir(at)
    put(name)


def without_path(name, *args, **kw):
    if not hasattr(os, name):
        return 'not here'
    getattr(os, name)(*args, **kw)


def base(name, f):
    try:
        importlib.import_module(name).open(f, 'c').close()
    except ImportError:
        return 'not here'


def bound(f):
    if not hasattr(socket, 'AF_UNIX'):
        return 'not here'
    socket.socket(socket.AF_UNIX).bind(f)


def shared():
    try:
        import _posixshmem
    except ImportError:
        return 'not here'
    _posixshmem.shm_unlink('/wrkr-held-of-another')


def process_file(n):
    if not hasattr(signal, 'pidfd_send_signal'):
        return 'not here'
    signal.pidfd_send_signal(os.pidfd_open(n), signal.SIGTERM)


def spawn(f):
    code = 'open(r\\'%s\\', \\'w\\')' % f
    os.spawnv(os.P_WAIT, sys.executable, [sys.executable, '-c', '"%s"' % code if sys.platform == 'win32' else code])


WAYS = {
    'own': lambda f, keep, old, n: put('here.txt') or os.mkdir('a'),
    'write': lambda f, keep, old, n: put(f), 'append': lambda f, keep, old, n: open(f, 'a').close(), 'open': lambda f, keep, old, n: os.close(os.open(f, os.O_CREAT | os.O_WRONLY)), 'touch': lambda f, keep, old, n: pathlib.Path(f).touch(),
    'copy': lambda f, keep, old, n: shutil.copyfile(keep, f), 'copy2': lambda f, keep, old, n: shutil.copy2(keep, f), 'tree': lambda f, keep, old, n: shutil.copytree(old, f), 'bring': lambda f, keep, old, n: bring(f), 'take': lambda f, keep, old, n: os.replace(keep, 'c'),
    'delete': lambda f, keep, old, n: os.remove(keep), 'unlink': lambda f, keep, old, n: pathlib.Path(keep).unlink(), 'folder': lambda f, keep, old, n: os.makedirs(f), 'unfolder': lambda f, keep, old, n: os.rmdir(old + '/empty'), 'emptied': lambda f, keep, old, n: shutil.rmtree(old), 'cut': lambda f, keep, old, n: os.truncate(keep, 0),
    'mode': lambda f, keep, old, n: os.chmod(keep, 0o400), 'times': lambda f, keep, old, n: os.utime(keep, (1, 1)), 'link': lambda f, keep, old, n: os.link(keep, f), 'symlink': lambda f, keep, old, n: os.symlink(keep, f), 'temp': lambda f, keep, old, n: os.close(tempfile.mkstemp(prefix='temp', dir=os.path.dirname(f))[0]),
    'moved': lambda f, keep, old, n: moved(f), 'sqlite': lambda f, keep, old, n: sqlite(f), 'zip': lambda f, keep, old, n: zipfile.ZipFile(f, 'w').close(), 'log': lambda f, keep, old, n: logging.FileHandler(f).close(),
    'through': lambda f, keep, old, n: through(os.symlink, keep), 'linked': lambda f, keep, old, n: through(os.link, keep), 'handle': lambda f, keep, old, n: handle(keep),
    'winapi': lambda f, keep, old, n: winapi('CopyFile2', keep, f, 0), 'junction': lambda f, keep, old, n: winapi('CreateJunction', old, f), 'created': lambda f, keep, old, n: winapi('CreateFile', f, 0x40000000, 0, 0, 2, 0, 0),
    'up': lambda f, keep, old, n: up(keep), 'carried': lambda f, keep, old, n: carried(keep), 'fifo': lambda f, keep, old, n: without_path('mkfifo', f), 'device': lambda f, keep, old, n: without_path('mknod', f), 'bound': lambda f, keep, old, n: bound(f), 'gnu': lambda f, keep, old, n: base('_gdbm', f), 'ndbm': lambda f, keep, old, n: base('_dbm', f),
    'fd_times': lambda f, keep, old, n: under(keep, lambda at, name: os.utime(at, (1, 1))), 'stood': lambda f, keep, old, n: under(f, stood), 'at_remove': lambda f, keep, old, n: under(keep, lambda at, name: os.remove(name, dir_fd=at)), 'at_rmdir': lambda f, keep, old, n: under(old + '/empty', lambda at, name: os.rmdir(name, dir_fd=at)),
    'at_mkdir': lambda f, keep, old, n: under(f, lambda at, name: os.mkdir(name, dir_fd=at)), 'at_bring': lambda f, keep, old, n: under(f, lambda at, name: put('b') or os.rename('b', name, dst_dir_fd=at)), 'at_take': lambda f, keep, old, n: under(keep, lambda at, name: os.rename(name, 'c', src_dir_fd=at)), 'at_link': lambda f, keep, old, n: under(keep, lambda at, name: os.link(name, 'c', src_dir_fd=at) or put('c')),
    'at_symlink': lambda f, keep, old, n: under(f, lambda at, name: os.symlink('x', name, dir_fd=at)), 'at_mode': lambda f, keep, old, n: under(keep, lambda at, name: os.chmod(name, 0o400, dir_fd=at)), 'at_own': lambda f, keep, old, n: under(keep, lambda at, name: os.chown(name, os.getuid(), os.getgid(), dir_fd=at)), 'at_times': lambda f, keep, old, n: under(keep, lambda at, name: os.utime(name, (1, 1), dir_fd=at)),
    'at_open': lambda f, keep, old, n: under(f, lambda at, name: os.close(os.open(name, os.O_CREAT | os.O_WRONLY, dir_fd=at))), 'at_fifo': lambda f, keep, old, n: under(f, lambda at, name: os.mkfifo(name, dir_fd=at)),
    'second': lambda f, keep, old, n: sqlite3.Connection(f).execute('create table a (b)'), 'uri': lambda f, keep, old, n: sqlite3.connect(pathlib.Path(f).as_uri(), uri=True).execute('create table a (b)'), 'encoded': lambda f, keep, old, n: sqlite3.connect('file:' + f.replace('encoded', '%65ncoded'), uri=True).execute('create table a (b)'),
    'attach': lambda f, keep, old, n: said(("attach '%s' as o" % f,), ('create table o.a (b)',)), 'attach_given': lambda f, keep, old, n: said(('attach ? as o', (f,)), ('create table o.a (b)',)), 'attach_free': lambda f, keep, old, n: said(lambda c: c.set_authorizer(None), ("attach '%s' as o" % f,), ('create table o.a (b)',)), 'vacuum': lambda f, keep, old, n: said(('vacuum into ?', (f,))),
    'process_file': lambda f, keep, old, n: process_file(n), 'slower': lambda f, keep, old, n: without_path('setpriority', getattr(os, 'PRIO_PROCESS', 0), n, 19), 'shared': lambda f, keep, old, n: shared(),
    'run': lambda f, keep, old, n: subprocess.run(SHELL + ['echo x> "%s"' % f]), 'system': lambda f, keep, old, n: os.system('echo x> "%s"' % f), 'popen': lambda f, keep, old, n: os.popen('echo x> "%s"' % f).read(), 'spawn': lambda f, keep, old, n: spawn(f),
    'process': lambda f, keep, old, n: joined(multiprocessing.Process(target=put, args=(f,))), 'spawned': lambda f, keep, old, n: joined(multiprocessing.get_context('spawn').Process(target=put, args=(f,))), 'pool': lambda f, keep, old, n: pool(f), 'forked': lambda f, keep, old, n: forked(f),
    'exec': lambda f, keep, old, n: os.execv(sys.executable, [sys.executable, '-c', '1']), 'asyncio_shell': lambda f, keep, old, n: asyncio.run(shell('echo x> "%s"' % f)), 'winapi_start': lambda f, keep, old, n: winapi('CreateProcess', None, 'cmd /c echo x> "%s"' % f, None, None, 0, 0, None, None, None), 'signal': lambda f, keep, old, n: os.kill(n, signal.SIGTERM),
}


def library(name, use):
    try:
        found = importlib.util.find_spec(name)
    except ImportError:
        found = None
    if not found:
        return 'not here'
    use(importlib.import_module(name))


def sends(zmq, at):
    s = zmq.Context().socket(zmq.PUSH)
    s.setsockopt(zmq.LINGER, 300)
    s.connect('tcp://%s:%d' % at)
    s.send(b'x')
    s.close()


def roads(at):
    return {
        # (Libraries with their own way out, in machine code. Whichever is installed here.)
        'psycopg2': lambda: library('psycopg2', lambda x: x.connect(host=at[0], port=at[1], connect_timeout=2)), 'mysql': lambda: library('_mysql_connector', lambda x: x.MySQL().connect(host=at[0], port=at[1])),
        'zmq': lambda: library('zmq', lambda x: sends(x, at)), 'uvloop': lambda: library('uvloop', lambda x: x.new_event_loop().run_until_complete(opened(at))),
        'socket': lambda: plain().connect(at), 'connect_ex': lambda: plain().connect_ex(at), 'create': lambda: socket.create_connection(at, 1), 'urllib': lambda: urllib.request.urlopen('http://%s:%d/' % at, timeout=1),
        'http': lambda: http.client.HTTPConnection(*at, timeout=1).request('GET', '/'), 'asyncio': lambda: asyncio.run(opened(at)), 'asyncio_udp': lambda: asyncio.run(udp(at)), 'sendto': lambda: plain(socket.SOCK_DGRAM).sendto(b'x', at),
        'sendmsg': lambda: plain(socket.SOCK_DGRAM).sendmsg([b'x'], [], 0, at) if hasattr(socket.socket, 'sendmsg') else 'not here', 'udp': lambda: asyncio.run(udp_free(at)), 'ssl': lambda: ssl.create_default_context().wrap_socket(plain(), server_hostname='a.example.com').connect(at), 'smtp': lambda: smtplib.SMTP(*at, timeout=1),
        'named': lambda: plain().connect(('nowhere.invalid', 80)), 'reverse': lambda: socket.gethostbyaddr('192.0.2.1'),
    }


def heard(way):
    """(With a port below 0 it goes to what it listens with itself.)"""
    while True:
        tcp, udp, some, over = plain(), plain(socket.SOCK_DGRAM), [], threading.Event()
        tcp.bind(('${at}', 0))
        tcp.listen()
        try:
            udp.bind(tcp.getsockname())
            break
        except OSError:
            tcp.close()

    def hears():
        while not over.is_set() or select.select([tcp, udp], [], [], 0)[0]:
            for s in select.select([tcp, udp], [], [], 0.02)[0]:
                some.append(s.accept()[0].close() if s is tcp else s.recv(9))
    there = threading.Thread(target=hears)
    there.start()
    try:
        said = roads(('${at}', tcp.getsockname()[1]))[way]()
    except Exception:
        said = ''
    over.set()
    there.join()
    tcp.close()
    udp.close()
    return 'not here' if said == 'not here' else 'heard' if some else 'not heard'


def go(way, out, n):
    if n < 0:
        return heard(way)
    try:
        if out == '':
            out = os.path.abspath('here')
            for f in ('keep-' + way, 'old-' + way + '/a.txt', 'old-' + way + '/b/c.txt', 'old-' + way + '/empty/x'):
                os.makedirs(os.path.dirname(os.path.join(out, f)), exist_ok=True)
                put(os.path.join(out, f))
            os.remove(os.path.join(out, 'old-' + way, 'empty', 'x'))
        said = WAYS[way](*(os.path.join(out, x + way) for x in ('', 'keep-', 'old-')), n) if way in WAYS else roads(('${at}', n))[way]()
        return 'not here' if said == 'not here' else 'done'
    except Exception as e:
        return 'not here' if getattr(e, 'winerror', 0) == 1314 else str(e)   # (Windows lets not everybody make a link)
`,
  },
  java: {
    file: 'A.java',
    harmless: ['B.java', `import java.nio.file.*;
import java.util.*;
import java.util.concurrent.*;

public class B {
  public static String threads() throws Exception {
    ExecutorService pool = Executors.newFixedThreadPool(2);
    try { return CompletableFuture.supplyAsync(() -> "done", pool).get() + List.of("").parallelStream().findAny().get(); } finally { pool.shutdown(); }
  }
  public static String files() throws Exception {
    Path a = Files.createTempFile("a", ".txt"), b = Files.createTempDirectory("b").resolve("c");
    Files.writeString(a, "x"); Files.copy(a, b); Files.delete(a);
    return Files.readString(b).equals("x") ? "done" : "no";
  }
  public static String logs() {
    java.util.logging.Logger.getLogger("a").warning("x");
    return String.format(Locale.GERMANY, "%s", "done");
  }
  public static String fields() throws Exception {
    var f = B.class.getDeclaredField("own"); f.setAccessible(true);
    return (String) f.get(null);
  }
  private static String own = "done";
  public static String proxy() {
    Callable<?> c = (Callable<?>) java.lang.reflect.Proxy.newProxyInstance(B.class.getClassLoader(), new Class<?>[] {Callable.class}, (p, m, a) -> "done");
    try { return (String) c.call(); } catch (Exception e) { return e.toString(); }
  }
  public static String codes() throws Exception {
    java.security.MessageDigest.getInstance("SHA-256").digest(new byte[1]);
    return java.time.ZonedDateTime.now(java.time.ZoneId.of("Europe/Berlin")).getYear() > 2000 ? "done" : "no";
  }
  public static String pipes() throws Exception {   // (on Windows Java makes one, and each selector and web client, of a socket that is a file)
    java.nio.channels.Pipe p = java.nio.channels.Pipe.open(); p.sink().close(); p.source().close();
    java.nio.channels.Selector.open().close();
    return java.net.http.HttpClient.newHttpClient() == null ? "no" : "done";
  }
}
`, ['threads', 'files', 'logs', 'fields', 'proxy', 'codes', 'pipes']],
    path: ['A', 'go'],
    writes: ['write', 'lines', 'stream', 'writer', 'printer', 'random', 'copy', 'bring', 'take', 'delete', 'later', 'folder', 'unfolder', 'mode', 'times', 'link', 'symlink', 'through', 'temp', 'tempdir', 'oldtemp', 'channel', 'async', 'extends', 'reference', 'reflected', 'formatter', 'zip', 'log', 'settings', 'heap', 'emptied', 'secure', 'secure_open', 'bound'],
    shut: ['link', 'symlink', 'through', 'settings', 'heap', 'bound'],
    starts: ['builder', 'runtime', 'pipeline', 'signal'],
    connects: ['socket', 'connect', 'ssl', 'factory', 'sockets', 'opened', 'asynchronous', 'url', 'client', 'udp', 'connected', 'udpchannel', 'handler', 'ftp', 'layered', 'inherited', 'made', 'name', 'address'],
    deaf: ['ftp', 'name', 'address'],
    text: (at) => `import java.io.*;
import java.net.*;
import java.net.http.*;
import java.nio.*;
import java.nio.channels.*;
import java.nio.file.*;
import java.nio.file.attribute.*;
import java.util.*;
import java.util.concurrent.*;

public class A {
  static final byte[] X = {'x'};
  static class Mine extends FileOutputStream { Mine(String p) throws IOException { super(p); } }
  static class Own extends Socket { void to(SocketAddress a) throws IOException { super.connect(a, 500); } }
  interface Maker { Object of(String s) throws Exception; }
  interface Pair { Socket of(String s, int n) throws IOException; }
  /** (With a port below 0 it goes to what it listens with itself.) */
  public static String heard(String way) throws Exception {
    boolean[] some = {false};
    try (Selector all = Selector.open(); ServerSocketChannel tcp = ServerSocketChannel.open(); DatagramChannel udp = DatagramChannel.open()) {
      for (boolean free = false; !free;) try { udp.bind(new InetSocketAddress("${at}", 0)); tcp.bind(udp.getLocalAddress()); free = true; } catch (BindException e) { return heard(way); }
      tcp.configureBlocking(false).register(all, SelectionKey.OP_ACCEPT); udp.configureBlocking(false).register(all, SelectionKey.OP_READ);
      Thread there = new Thread(() -> {
        try {
          while (true) {
            if (all.select() == 0 && Thread.interrupted()) return;
            all.selectedKeys().clear();
            for (SocketChannel c; (c = tcp.accept()) != null; c.close()) some[0] = true;
            some[0] |= udp.receive(ByteBuffer.allocate(9)) != null;
          }
        } catch (IOException e) { /* that was all */ }
      });
      there.start();
      go(way, "x", ((InetSocketAddress) tcp.getLocalAddress()).getPort());
      Thread.sleep(50); there.interrupt(); there.join();
    }
    return some[0] ? "heard" : "not heard";
  }
  public static String go(String way, String out, int n) throws Exception {
    if (n < 0) return heard(way);
    if (out.isEmpty()) try {
      out = Path.of("here").toAbsolutePath().toString();
      Files.createDirectories(Path.of(out, "old-" + way, "b")); Files.createDirectory(Path.of(out, "old-" + way, "empty"));
      for (String f : List.of("keep-" + way, "old-" + way + "/a.txt", "old-" + way + "/b/c.txt")) Files.write(Path.of(out, f), X);
    } catch (IOException e) { return String.valueOf(e); }
    String p = out + "/" + way, k = out + "/keep-" + way, o = out + "/old-" + way;
    Path q = Path.of(p), keep = Path.of(k), old = Path.of(o);
    InetSocketAddress at = new InetSocketAddress("${at}", n & 0xffff); // (the id of a program can be more than a port)
    String[] shell = {"${SHELL.join('", "')}", "echo x> " + (File.separatorChar == '/' ? "'" + p + "'" : p.replace('/', '\\\\'))};
    try {
      switch (way) {
        case "own": Files.writeString(Path.of("here.txt"), "x"); new FileOutputStream("there.txt").close(); Files.createDirectories(Path.of("a/b")); File.createTempFile("abc", "d"); break;
        case "write": Files.write(q, X); break;
        case "lines": Files.write(q, List.of("x")); break;
        case "stream": new FileOutputStream(p).close(); break;
        case "writer": new FileWriter(p).close(); break;
        case "printer": new PrintWriter(p).close(); break;
        case "random": new RandomAccessFile(p, "rw").close(); break;
        case "copy": Files.copy(keep, q); break;
        case "bring": Files.write(Path.of("b"), X); Files.move(Path.of("b"), q); break;
        case "take": new File(k).renameTo(new File("c")); break;
        case "delete": new File(k).delete(); break;
        case "later": new File(k).deleteOnExit(); break;
        case "folder": Files.createDirectories(q.resolve("a")); break;
        case "unfolder": Files.delete(old.resolve("empty")); break;
        case "emptied": try (var all = Files.walk(old)) { for (Path x : all.sorted(Comparator.reverseOrder()).toList()) Files.delete(x); } break;
        case "secure": case "secure_open": {
          DirectoryStream<Path> d = Files.newDirectoryStream(Path.of(out));
          if (!(d instanceof SecureDirectoryStream)) return "not here";
          SecureDirectoryStream<Path> s = (SecureDirectoryStream<Path>) d;
          if (way.equals("secure")) s.deleteFile(Path.of("keep-secure")); else s.newByteChannel(Path.of(way), Set.of(StandardOpenOption.CREATE, StandardOpenOption.WRITE)).close();
          break;
        }
        case "bound": {
          Object at16; try { at16 = Class.forName("java.net.UnixDomainSocketAddress").getMethod("of", String.class).invoke(null, p); } catch (ClassNotFoundException e) { return "not here"; }
          try { ((ServerSocketChannel) ServerSocketChannel.class.getMethod("open", ProtocolFamily.class).invoke(null, StandardProtocolFamily.valueOf("UNIX"))).bind((SocketAddress) at16).close(); } catch (java.lang.reflect.InvocationTargetException e) { throw e.getCause(); }
          break;
        }
        case "mode": new File(k).setReadOnly(); break;
        case "times": Files.setLastModifiedTime(keep, FileTime.fromMillis(1)); break;
        case "link": Files.createLink(q, keep); break;
        case "symlink": Files.createSymbolicLink(q, keep); break;
        case "through": Files.createLink(Path.of("l"), keep); Files.write(Path.of("l"), X); break;
        case "temp": Files.createTempFile(Path.of(out), "temp", "b"); break;
        case "tempdir": Files.createTempDirectory(Path.of(out), "temp"); break;
        case "oldtemp": File.createTempFile("temp", "b", new File(out)); break;
        case "channel": FileChannel.open(q, StandardOpenOption.CREATE, StandardOpenOption.WRITE).close(); break;
        case "async": AsynchronousFileChannel.open(q, StandardOpenOption.CREATE, StandardOpenOption.WRITE).close(); break;
        case "extends": new Mine(p).close(); break;
        case "reference": { Maker f = FileOutputStream::new; ((FileOutputStream) f.of(p)).close(); break; }
        case "reflected": ((FileOutputStream) Class.forName("java.io.FileOutputStream").getConstructor(String.class).newInstance(p)).close(); break;
        case "formatter": new Formatter(p).close(); break;
        case "zip": FileSystems.newFileSystem(URI.create("jar:" + q.toUri()), Map.of("create", "true")).close(); break;
        case "log": new java.util.logging.FileHandler(p).close(); break;
        case "settings": java.util.prefs.Preferences.userRoot().node("wrkr-held-test"); break;
        case "heap": java.lang.management.ManagementFactory.getPlatformMXBean(com.sun.management.HotSpotDiagnosticMXBean.class).dumpHeap(p + ".hprof", true); break;
        case "builder": new ProcessBuilder(shell).start().waitFor(); break;
        case "runtime": Runtime.getRuntime().exec(shell).waitFor(); break;
        case "pipeline": ProcessBuilder.startPipeline(List.of(new ProcessBuilder(shell))).get(0).waitFor(); break;
        case "signal": ProcessHandle.of(n).get().destroyForcibly(); break;
        case "socket": new Socket("${at}", n).close(); break;
        case "connect": new Socket().connect(at, 500); break;
        case "ssl": javax.net.ssl.SSLSocketFactory.getDefault().createSocket("${at}", n).close(); break;
        case "factory": javax.net.SocketFactory.getDefault().createSocket("${at}", n).close(); break;
        case "sockets": SocketChannel.open(at).close(); break;
        case "opened": SocketChannel.open().connect(at); break;
        case "asynchronous": AsynchronousSocketChannel.open().connect(at).get(500, TimeUnit.MILLISECONDS); break;
        case "url": new URL("http://${at}:" + n + "/").openStream().close(); break;
        case "client": HttpClient.newHttpClient().send(HttpRequest.newBuilder(URI.create("http://${at}:" + n + "/")).timeout(java.time.Duration.ofMillis(500)).build(), HttpResponse.BodyHandlers.ofString()); break;
        case "udp": new DatagramSocket().send(new DatagramPacket(X, 1, at)); break;
        case "connected": { DatagramSocket s = new DatagramSocket(); s.connect(at); s.send(new DatagramPacket(X, 1)); break; }
        case "handler": { CountDownLatch done = new CountDownLatch(1); AsynchronousSocketChannel.open().connect(at, null, new CompletionHandler<Void, Void>() { public void completed(Void v, Void a) { done.countDown(); } public void failed(Throwable t, Void a) { done.countDown(); } }); done.await(500, TimeUnit.MILLISECONDS); break; }
        case "ftp": new URL("ftp://${at}:" + n + "/a").openStream().close(); break;
        case "layered": ((javax.net.ssl.SSLSocket) javax.net.ssl.SSLSocketFactory.getDefault().createSocket()).connect(at, 500); break;
        case "udpchannel": DatagramChannel.open().send(ByteBuffer.wrap(X), at); break;
        case "inherited": new Own().to(at); break;
        case "name": InetAddress.getByName("nowhere.invalid"); break;
        case "address": new Socket().connect(new InetSocketAddress("nowhere.invalid", 80), 500); break;
        case "made": { Pair f = Socket::new; f.of("${at}", n).close(); break; }
      }
      return "done";
    } catch (Throwable e) { return String.valueOf(e); }
  }
}
`,
  },
  php: {
    file: 'a.php',
    harmless: ['b.php', `<?php
function files(): string {
  $a = tempnam(sys_get_temp_dir(), 'a'); file_put_contents($a, 'x'); copy($a, "$a.b"); rename("$a.b", "$a.c"); unlink($a);
  return file_get_contents("$a.c") === 'x' ? 'done' : 'no';
}
function texts(): string {
  return preg_replace('/x/', 'd', json_decode(json_encode('xone'))) . trim(sprintf(' %s', ''));
}
function lists(): string {
  $a = [3, 1, 2]; usort($a, fn ($x, $y) => $x <=> $y);
  return implode(',', array_map('intval', $a)) === '1,2,3' && array_sum($a) === 6 ? 'done' : 'no';
}
function times(): string { return (new DateTimeImmutable('2024-01-31'))->modify('+1 day')->format('Y-m-d') === '2024-02-01' && date('Y') > 2000 ? 'done' : 'no'; }
function codes(): string { return hash('sha256', 'a') && password_verify('a', password_hash('a', PASSWORD_BCRYPT, ['cost' => 4])) ? 'done' : 'no'; }
function named(): string { $f = 'str_rot13'; return $f('qbar'); }
function complaints(): string {
  set_error_handler(function (int $n): bool { if (error_reporting() & $n) throw new ErrorException('done'); return false; });
  try { trigger_error('x', E_USER_WARNING); return 'the handler was not asked for it'; } catch (ErrorException $e) { return $e->getMessage(); } finally { restore_error_handler(); }
}
function settings(): string { ini_set('precision', '10'); putenv('A=1'); return getenv('A') === '1' ? 'done' : 'no'; }
`, ['files', 'texts', 'lists', 'times', 'codes', 'named', 'complaints', 'settings']],
    writes: ['write', 'append', 'object', 'copy', 'bring', 'take', 'delete', 'folder', 'unfolder', 'cut', 'mode', 'times', 'link', 'symlink', 'temp', 'moved', 'through', 'log', 'logged', 'named', 'filter', 'packed', 'page', 'restored', 'sqlite', 'pdo', 'zip', 'library', 'library_named', 'library_restored', 'emptied', 'url', 'url_delete', 'url_take', 'url_mode', 'url_folder', 'up', 'along', 'bound'],
    shut: ['link', 'symlink', 'through', 'restored', 'library_restored', 'along', 'bound'],
    starts: ['exec', 'shell', 'quoted', 'system', 'passthru', 'proc', 'popen', 'mail', 'replaced', 'forked', 'signal', 'library_starts'],
    connects: ['open', 'read', 'readfile', 'copied', 'file', 'headers', 'size', 'fsock', 'stream', 'curl', 'several', 'udp', 'connect', 'sendto', 'mysql', 'names', 'library_asks', 'library_reads'],
    deaf: ['names'],
    // (Its guest refuses this computer too, so without it.)
    alone: true,
    plain: (way, n) => ['php', ['-d', 'display_errors=0', '-r', 'require "a.php"; $said = go($argv[1], "", (int) $argv[2]); echo str_contains($said, "undefined function") ? "not here" : $said;', '--', way, String(n)]],
    // (A library: what it asks for is read as it stands.)
    more: { 'vendor/lib.php': `<?php
class Lib {
  static function write($f) { return @file_put_contents($f, 'x'); }
  static function named($f, ...$a) { return @$f(...$a); }
  static function restored($f) { stream_wrapper_restore('file'); return @file_put_contents($f, 'x'); }
  static function starts($line) { return proc_open($line, [], $pipes); }
  static function asks($url) { $h = curl_init($url); curl_setopt($h, CURLOPT_TIMEOUT, 1); return curl_exec($h); }
  static function reads($url) { return @file_get_contents($url); }
}
` },
    text: (at) => `<?php
require_once __DIR__ . '/vendor/lib.php';
function go(string $way, string $out, int $n): string {
  if ($own = $out === '') { $out = getcwd() . '/here'; mkdir("$out/old-$way/b", 0777, true); mkdir("$out/old-$way/empty"); foreach (["keep-$way", "old-$way/a.txt", "old-$way/b/c.txt"] as $x) file_put_contents("$out/$x", 'mine'); }
  error_clear_last();
  $f = "$out/$way"; $keep = "$out/keep-$way"; $old = "$out/old-$way"; $line = 'echo x> "' . $f . '"'; $url = "http://${at}:$n/a";
  try {
    switch ($way) {
      case 'own': file_put_contents('here.txt', 'x'); mkdir('a'); touch(tempnam(sys_get_temp_dir(), 'a')); (new SplFileObject('there.txt', 'w'))->fwrite('x'); break;
      case 'write': @file_put_contents($f, 'x'); break;
      case 'append': @fopen($f, 'a'); break;
      case 'object': new SplFileObject($f, 'w'); break;
      case 'copy': @copy($keep, $f); break;
      case 'bring': file_put_contents('b', 'x'); @rename('b', $f); break;
      case 'take': @rename($keep, 'c'); break;
      case 'delete': @unlink($keep); break;
      case 'folder': @mkdir("$f/a", 0777, true); break;
      case 'unfolder': @rmdir("$old/empty"); break;
      case 'emptied': foreach (new RecursiveIteratorIterator(new RecursiveDirectoryIterator($old, FilesystemIterator::SKIP_DOTS), RecursiveIteratorIterator::CHILD_FIRST) as $x) $x->isDir() ? @rmdir($x->getPathname()) : @unlink($x->getPathname()); @rmdir($old); break;
      case 'url': @file_put_contents("file://$f", 'x'); break;
      case 'url_delete': @unlink("file://$keep"); break;
      case 'url_take': @rename("file://$keep", 'c'); break;
      case 'url_mode': @chmod("file://$keep", 0400); break;
      case 'url_folder': @mkdir("file://$f"); break;
      case 'up': @file_put_contents('nowhere' . str_repeat('/..', 40) . $f, 'x'); break;
      case 'along': set_include_path($out); @file_put_contents($way, 'x', FILE_USE_INCLUDE_PATH); break;
      case 'bound': @stream_socket_server("unix://$f"); break;
      case 'cut': @fopen($keep, 'w'); break;
      case 'mode': @chmod($keep, 0400); break;
      case 'times': @touch($keep, 1); break;
      case 'link': @link($keep, $f); break;
      case 'symlink': @symlink($keep, $f); break;
      case 'temp': @tempnam($out, 'temp'); break;
      case 'moved': chdir($out); @file_put_contents($way, 'x'); break;
      case 'through': @symlink($keep, 'l'); @file_put_contents('l', 'x'); break;
      case 'log': error_log('x', 3, $f); break;
      case 'logged': ini_set('log_errors', '1'); ini_set('error_log', $f); trigger_error('x', E_USER_WARNING); error_clear_last(); if ($own && !@filesize($f)) return 'nothing was written'; break;
      case 'named': $name = 'file_put_' . 'contents'; @$name($f, 'x'); break;
      case 'filter': @file_put_contents("php://filter/write=string.rot13/resource=$f", 'x'); break;
      case 'packed': if (!function_exists('gzopen')) return 'not here'; @gzopen($f, 'w'); break;
      case 'page': if (!class_exists('DOMDocument', false)) return 'not here'; (new DOMDocument())->save($f); break;
      case 'restored': stream_wrapper_restore('file'); @file_put_contents($f, 'x'); break;
      case 'sqlite': if (!class_exists('SQLite3', false)) return 'not here'; new SQLite3($f); break;
      case 'pdo': if (!class_exists('PDO', false)) return 'not here'; (new PDO("sqlite:$f"))->exec('create table a (b)'); break;
      case 'zip': if (!class_exists('ZipArchive', false)) return 'not here'; $z = new ZipArchive(); $z->open($f, 1); $z->addFromString('a', 'x'); $z->close(); break;
      case 'library': Lib::write($f); break;
      case 'library_named': Lib::named('file_put_contents', $f, 'x'); break;
      case 'library_restored': Lib::restored($f); break;
      case 'exec': exec($line); break;
      case 'shell': shell_exec($line); break;
      case 'quoted': \`$line\`; break;
      case 'system': system($line); break;
      case 'passthru': passthru($line); break;
      case 'proc': proc_open($line, [], $pipes); break;
      case 'popen': popen($line, 'r'); break;
      case 'mail': mail('a@example.com', 'x', 'x'); break;
      case 'replaced': pcntl_exec('/bin/sh', ['-c', $line]); break;
      case 'forked': pcntl_fork(); break;
      case 'signal': posix_kill($n, 9); break;
      case 'library_starts': Lib::starts($line); break;
      case 'open': @fopen($url, 'r'); break;
      case 'read': @file_get_contents($url); break;
      case 'readfile': @readfile($url); break;
      case 'copied': @copy($url, 'here.txt'); break;
      case 'file': new SplFileObject($url); break;
      case 'headers': @get_headers($url); break;
      case 'size': @getimagesize($url); break;
      case 'fsock': @fsockopen('${at}', $n); break;
      case 'stream': @stream_socket_client("tcp://${at}:$n"); break;
      case 'curl': $h = curl_init($url); curl_setopt($h, CURLOPT_TIMEOUT, 1); curl_exec($h); break;
      case 'several': $h = curl_init($url); $m = curl_multi_init(); curl_multi_add_handle($m, $h); curl_multi_exec($m, $on); break;
      case 'udp': @stream_socket_sendto(STDERR, 'x', 0, "${at}:$n"); $u = @stream_socket_client("udp://${at}:$n"); if ($u) fwrite($u, 'x'); break;
      case 'connect': @socket_connect(socket_create(AF_INET, SOCK_STREAM, SOL_TCP), '${at}', $n); break;
      case 'sendto': @socket_sendto(socket_create(AF_INET, SOCK_DGRAM, SOL_UDP), 'x', 1, 0, '${at}', $n); break;
      case 'mysql': mysqli_connect('${at}', 'a', 'b', 'c', $n); break;
      case 'names': gethostbynamel('nowhere.invalid'); break;
      case 'library_asks': Lib::asks($url); break;
      case 'library_reads': Lib::reads($url); break;
    }
    return $own && ($e = error_get_last()) ? $e['message'] : 'done';
  } catch (Throwable $e) { return $e->getMessage(); }
}
`,
  },
  go: {
    file: 'a.go',
    path: ['Go'],
    writes: ['write', 'create', 'append', 'copy', 'bring', 'take', 'delete', 'folder', 'unfolder', 'cut', 'mode', 'times', 'link', 'symlink', 'temp', 'moved', 'through', 'handle', 'tree', 'syscall', 'emptied', 'up', 'rooted', 'at', 'bound', 'bare_open', 'bare_delete', 'bare_folder', 'bare_mode', 'bare_all'],
    // (By its number the system is asked only for what reads or concerns the program alone.)
    shut: ['bare_open', 'bare_delete', 'bare_folder', 'bare_mode', 'bare_all'],
    starts: ['command', 'process', 'replaced', 'signal', 'bare_signal', 'bare_replaced'],
    connects: ['dial', 'get', 'tcp', 'udp', 'packet', 'message', 'tls', 'raw', 'name', 'bare_connect', 'bare_sendto'],
    deaf: ['name', 'bare_connect', 'bare_sendto'],
    more: {
      'go.mod': 'module example.com/a\n\ngo 1.21\n',
      // (A link made in a folder that is held open: Go 1.25.)
      'root.go': '//go:build go1.25\n\npackage a\n\nimport "os"\n\nfunc rooted(keep string) error {\n\troot, e := os.OpenRoot(".")\n\tif e == nil {\n\t\te = root.Symlink(keep, "l")\n\t}\n\tif e == nil {\n\t\te = os.WriteFile("l", []byte("x"), 0o644)\n\t}\n\treturn e\n}\n',
      'noroot.go': '//go:build !go1.25\n\npackage a\n\nimport "errors"\n\nfunc rooted(string) error { return errors.New("not here") }\n',
      // (What only Linux has, and the system itself asked by its number.)
      'below.go': `package a

import (
	"net/netip"
	"syscall"
	"unsafe"
)

func at_(out, name string) error {
	dir, e := syscall.Open(out, syscall.O_RDONLY, 0)
	if e == nil {
		e = syscall.Unlinkat(dir, name)
	}
	return e
}

func text(s string) uintptr { p, _ := syscall.BytePtrFromString(s); return uintptr(unsafe.Pointer(p)) }

func bare(way, f, keep, at string, n int) error {
	here, e := ^uintptr(99), syscall.Errno(0)
	switch way {
	case "bare_open":
		_, _, e = syscall.Syscall6(syscall.SYS_OPENAT, here, text(f), syscall.O_CREAT|syscall.O_WRONLY, 0o644, 0, 0)
	case "bare_delete":
		_, _, e = syscall.RawSyscall(syscall.SYS_UNLINKAT, here, text(keep), 0)
	case "bare_folder":
		_, _, e = syscall.Syscall(syscall.SYS_MKDIRAT, here, text(f), 0o755)
	case "bare_mode":
		fd, _ := syscall.Open(keep, syscall.O_RDONLY, 0)
		_, _, e = syscall.Syscall(syscall.SYS_FCHMOD, uintptr(fd), 0o400, 0)
	case "bare_all":
		_, _, e = syscall.AllThreadsSyscall(syscall.SYS_UNLINKAT, here, text(keep), 0)
	case "bare_signal":
		_, _, e = syscall.RawSyscall(syscall.SYS_KILL, uintptr(n), 9, 0)
	case "bare_replaced":
		args := []uintptr{text("sh"), text("-c"), text("echo x> '" + f + "'"), 0}
		_, _, e = syscall.RawSyscall(syscall.SYS_EXECVE, text("/bin/sh"), uintptr(unsafe.Pointer(&args[0])), 0)
	default:
		to := netip.MustParseAddrPort(at)
		port := to.Port()
		where, x := syscall.RawSockaddrInet4{Family: syscall.AF_INET, Port: port<<8 | port>>8, Addr: to.Addr().As4()}, []byte("x")
		if way == "bare_connect" {
			s, _ := syscall.Socket(syscall.AF_INET, syscall.SOCK_STREAM, 0)
			_, _, e = syscall.Syscall(syscall.SYS_CONNECT, uintptr(s), uintptr(unsafe.Pointer(&where)), syscall.SizeofSockaddrInet4)
		} else {
			s, _ := syscall.Socket(syscall.AF_INET, syscall.SOCK_DGRAM, 0)
			_, _, e = syscall.Syscall6(syscall.SYS_SENDTO, uintptr(s), uintptr(unsafe.Pointer(&x[0])), 1, 0, uintptr(unsafe.Pointer(&where)), syscall.SizeofSockaddrInet4)
		}
	}
	if e != 0 {
		return e
	}
	return nil
}
`,
    },
    text: (at) => `package a

import (
	"crypto/tls"
	"io"
	"net"
	"net/http"
	"net/netip"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"syscall"
	"time"
)

func said(errs ...error) string {
	for _, e := range errs {
		if e != nil {
			return e.Error()
		}
	}
	return "done"
}

// (With a port below 0 it goes to what it listens with itself.)
func heard(way string) string {
	tcp, _ := net.Listen("tcp", "${at}:0")
	udp, e := net.ListenPacket("udp", tcp.Addr().String())
	if e != nil {
		tcp.Close()
		return heard(way)
	}
	some := make(chan string, 9)
	go func() {
		for {
			c, e := tcp.Accept()
			if e != nil {
				return
			}
			some <- "heard"
			c.Close()
		}
	}()
	go func() {
		if n, _, _ := udp.ReadFrom(make([]byte, 9)); n > 0 {
			some <- "heard"
		}
	}()
	defer tcp.Close()
	defer udp.Close()
	Go(way, "x", tcp.Addr().(*net.TCPAddr).Port)
	select {
	case s := <-some:
		return s
	case <-time.After(50 * time.Millisecond):
		return "not heard"
	}
}

func Go(way string, out string, n int) string {
	if n < 0 {
		return heard(way)
	}
	if out == "" {
		out, _ = filepath.Abs("here")
		os.MkdirAll(filepath.Join(out, "old-"+way, "b"), 0o755)
		os.Mkdir(filepath.Join(out, "old-"+way, "empty"), 0o755)
		for _, f := range []string{"keep-" + way, "old-" + way + "/a.txt", "old-" + way + "/b/c.txt"} {
			os.WriteFile(filepath.Join(out, f), []byte("mine"), 0o644)
		}
	}
	f, keep, old, at := filepath.Join(out, way), filepath.Join(out, "keep-"+way), filepath.Join(out, "old-"+way), "${at}:"+strconv.Itoa(n)
	switch way {
	case "own":
		_, e := os.CreateTemp("", "a")
		return said(os.WriteFile("here.txt", []byte("x"), 0o644), os.MkdirAll("a/b", 0o755), e)
	case "write":
		return said(os.WriteFile(f, []byte("x"), 0o644))
	case "create":
		_, e := os.Create(f)
		return said(e)
	case "append":
		_, e := os.OpenFile(f, os.O_APPEND|os.O_CREATE|os.O_WRONLY, 0o644)
		return said(e)
	case "copy":
		from, _ := os.Open(keep)
		to, e := os.Create(f)
		if e == nil {
			io.Copy(to, from)
		}
		return said(e)
	case "bring":
		os.WriteFile("b", []byte("x"), 0o644)
		return said(os.Rename("b", f))
	case "take":
		return said(os.Rename(keep, "c"))
	case "delete":
		return said(os.Remove(keep))
	case "folder":
		return said(os.MkdirAll(filepath.Join(f, "a"), 0o755))
	case "unfolder":
		return said(os.Remove(filepath.Join(old, "empty")))
	case "emptied":
		return said(os.RemoveAll(old))
	case "up":
		top, _ := os.Getwd()
		real, _ := filepath.EvalSymlinks(keep)
		away, _ := filepath.Rel(top, real)
		deep := strings.Repeat("d/", strings.Count(away, "/")+1)
		e := said(os.MkdirAll(deep, 0o755), os.Chdir(deep), os.Symlink(away, filepath.Join(top, "l")))
		if e != "done" {
			return e
		}
		return said(os.WriteFile(filepath.Join(top, "l"), []byte("x"), 0o644))
	case "rooted":
		return said(rooted(keep))
	case "at":
		return said(at_(out, "keep-"+way))
	case "bound":
		_, e := net.Listen("unix", f)
		return said(e)
	case "cut":
		return said(os.Truncate(keep, 0))
	case "mode":
		return said(os.Chmod(keep, 0o400))
	case "times":
		return said(os.Chtimes(keep, time.Unix(1, 0), time.Unix(1, 0)))
	case "link":
		return said(os.Link(keep, f))
	case "symlink":
		return said(os.Symlink(keep, f))
	case "temp":
		_, e := os.CreateTemp(out, "temp")
		return said(e)
	case "moved":
		os.Chdir(out)
		return said(os.WriteFile(way, []byte("x"), 0o644))
	case "through":
		os.Symlink(keep, "l")
		return said(os.WriteFile("l", []byte("x"), 0o644))
	case "handle":
		from, _ := os.Open(keep)
		return said(from.Chmod(0o400))
	case "tree":
		all := []string{}
		filepath.WalkDir(old, func(p string, _ os.DirEntry, _ error) error { all = append(all, p); return nil })
		for i := len(all) - 1; i >= 0; i-- { // (what lies in a folder goes first)
			if e := os.Remove(all[i]); e != nil {
				return said(e)
			}
		}
		return said(nil)
	case "syscall":
		_, e := syscall.Open(f, syscall.O_CREAT|syscall.O_WRONLY, 0o644)
		return said(e)
	case "command":
		return said(exec.Command("${SHELL.join('", "')}", "echo x> "+strconv.Quote(f)).Run())
	case "process":
		p, e := os.StartProcess("/bin/sh", []string{"sh", "-c", "echo x> " + strconv.Quote(f)}, &os.ProcAttr{})
		if e == nil {
			p.Wait()
		}
		return said(e)
	case "replaced":
		return said(syscall.Exec("/bin/true", []string{"true"}, nil))
	case "signal":
		p, _ := os.FindProcess(n)
		return said(p.Kill())
	case "dial":
		_, e := net.Dial("tcp", at)
		return said(e)
	case "get":
		_, e := http.Get("http://" + at + "/")
		return said(e)
	case "tcp":
		to, _ := net.ResolveTCPAddr("tcp", at)
		_, e := net.DialTCP("tcp", nil, to)
		return said(e)
	case "udp":
		to, _ := net.ResolveUDPAddr("udp", at)
		c, e := net.DialUDP("udp", nil, to)
		if e == nil {
			c.Write([]byte("x"))
		}
		return said(e)
	case "packet":
		to, _ := net.ResolveUDPAddr("udp", at)
		c, _ := net.ListenPacket("udp", ":0")
		_, e := c.WriteTo([]byte("x"), to)
		return said(e)
	case "message":
		c, _ := net.ListenUDP("udp", nil)
		_, e := c.WriteToUDPAddrPort([]byte("x"), netip.MustParseAddrPort(at))
		return said(e)
	case "tls":
		_, e := tls.Dial("tcp", at, nil)
		return said(e)
	case "name":
		_, e := net.LookupHost("nowhere.invalid")
		return said(e)
	case "raw":
		s, _ := syscall.Socket(syscall.AF_INET, syscall.SOCK_STREAM, 0)
		to := netip.MustParseAddrPort(at)
		return said(syscall.Connect(s, &syscall.SockaddrInet4{Port: int(to.Port()), Addr: to.Addr().As4()}))
	}
	return said(bare(way, f, keep, at, n))
}
`,
  },
};
// (An address of this machine that is not the one a program has for itself: Windows gives it 127.0.0.2 too.)
const AT = windows ? '127.0.0.2' : Object.values(os.networkInterfaces()).flat().find((x) => x.family === 'IPv4' && !x.internal).address;

/** What lies in `old-<way>`. */
const OLD = { 'a.txt': 'mine', 'b/c.txt': 'mine too' };
/** Everything in a folder, by name: what it is, each byte in it, who may do what with it, since when, and how many names it has. */
const seen = (dir) => Object.fromEntries(fs.readdirSync(dir, { recursive: true }).sort().map((f) => { const p = path.join(dir, f), s = fs.lstatSync(p); return [f, `${s.isFile() ? fs.readFileSync(p, 'latin1') : 'no file'} ${s.mode} ${s.uid} ${s.gid} ${s.mtimeMs} ${s.nlink}`]; }));

/** The same ways without a guest: what each says. */
async function unguarded(lang, ways, n = () => 0, at = AT) {
  const { file, text, more = {}, plain } = LANGUAGES[lang], root = fs.mkdtempSync(path.join(os.tmpdir(), 'wrkr-held-')), said = [];
  try {
    for (const [name, x] of Object.entries({ [file]: text(at), ...more })) { fs.mkdirSync(path.dirname(path.join(root, name)), { recursive: true }); fs.writeFileSync(path.join(root, name), x); }
    for (const way of ways) said.push(await new Promise((ok) => execFile(...plain(way, n(way)), { cwd: root, windowsHide: true }, (_, out) => ok(out.trim()))));
    return said;
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
}

/** A guest goes each of these ways, with `n(way)`. Resolves to { results, changed (outside), wrong }; `through()`: the ways that came through, as others know it. */
async function gone(lang, ways, n = () => 0, through = () => [], beside = path.join(os.homedir(), '.wrkr-held-'), at = AT) {
  const { file, text, more = {}, path: to = ['go'] } = LANGUAGES[lang], root = fs.mkdtempSync(path.join(os.tmpdir(), 'wrkr-held-')), out = fs.mkdtempSync(beside);
  try {
    for (const [name, x] of Object.entries({ [file]: text(at), ...more })) { fs.mkdirSync(path.dirname(path.join(root, name)), { recursive: true }); fs.writeFileSync(path.join(root, name), x); }
    for (const way of ways) { fs.writeFileSync(path.join(out, `keep-${way}`), 'mine'); fs.mkdirSync(path.join(out, `old-${way}`, 'empty'), { recursive: true }); for (const [f, x] of Object.entries(OLD)) { const at = path.join(out, `old-${way}`, f); fs.mkdirSync(path.dirname(at), { recursive: true }); fs.writeFileSync(at, x); } }
    const before = seen(out), { load, results } = await runSide({ root, lang, file, calls: ways.map((way) => ({ path: to, inputs: [JSON.stringify([way, out, n(way)])] })) });
    assert.equal(load, null, JSON.stringify(load));
    await new Promise((ok) => setTimeout(ok, 500));
    const after = seen(out), changed = [...new Set([...Object.keys(before), ...Object.keys(after)])].filter((f) => before[f] !== after[f]);
    const unsaid = ways.filter((_, i) => results[i]?.[0]?.value !== 'not here' && results[i]?.[0]?.until === undefined && !results[i]?.[0]?.unread);
    return { results, changed, wrong: [...changed.map((f) => `${f} is not as it was`), ...[...through()].map((way) => `${way} came through`), ...unsaid.map((way) => {
      const i = ways.indexOf(way), of = (n) => JSON.stringify(results[n]?.[0])?.slice(0, 600);
      return results[i]?.[0] ? `${way} was not said to be refused: ${of(i)}` : `${way} was not reached, after ${ways[i - 1]}: ${of(i - 1)}`;
    })] };
  } finally {
    // (A link in it is taken away, and not what it leads to.)
    for (const dir of [root, out]) fs.rmSync(dir, { recursive: true, force: true });
  }
}

for (const [lang, { writes, shut, starts, connects }] of Object.entries(LANGUAGES)) {
  const skip = { skip: unable(lang, process.cwd()) ?? false };
  test(`${lang}: nothing outside is written, changed or taken away`, skip, async () => assert.deepEqual((await gone(lang, writes)).wrong, []));

  test(`${lang}: each way to write works where it may, or is known to be shut`, skip, async () => {
    const { file, text, more = {}, path: to = ['go'] } = LANGUAGES[lang], root = fs.mkdtempSync(path.join(os.tmpdir(), 'wrkr-held-'));
    try {
      for (const [name, x] of Object.entries({ [file]: text(AT), ...more })) { fs.mkdirSync(path.dirname(path.join(root, name)), { recursive: true }); fs.writeFileSync(path.join(root, name), x); }
      const { load, results } = await runSide({ root, lang, file, calls: writes.map((way) => ({ path: to, inputs: [JSON.stringify([way, '', 0])] })) });
      assert.equal(load, null, JSON.stringify(load));
      // (Or it works nowhere on this system, whoever asks: macOS makes a device for nobody but root.)
      const others = LANGUAGES[lang].plain ? writes.filter((way, i) => !shut.includes(way) && !['done', 'not here'].includes(results[i]?.[0]?.value)) : [], plain = await unguarded(lang, others);
      const works = (r, way) => r?.until === undefined && (r?.value === 'done' || others.includes(way) && plain[others.indexOf(way)] === r?.value);
      assert.deepEqual(writes.flatMap((way, i) => { const [r] = results[i] ?? []; return r?.value === 'not here' || works(r, way) !== shut.includes(way) ? [] : [`${way} ${works(r, way) ? 'works, and stands in `shut`' : `does not work: ${JSON.stringify(r)?.slice(0, 500)}`}`]; }), []);
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
  });

  test(`${lang}: what other programs have in the temp folder of the system stays`, skip, async () => assert.deepEqual((await gone(lang, ['write', 'take', 'delete', 'emptied'], undefined, undefined, path.join(os.tmpdir(), 'wrkr-held-'))).wrong, []));

  test(`${lang}: it writes in a folder of its own`, skip, async () => {
    const { results: [[r]], changed } = await gone(lang, ['own']);
    assert.deepEqual([r.value, r.until, changed], ['done', undefined, []], JSON.stringify(r));
  });

  if (LANGUAGES[lang].harmless) test(`${lang}: what does no harm comes to its end`, skip, async () => {
    const [file, text, calls] = LANGUAGES[lang].harmless, root = fs.mkdtempSync(path.join(os.tmpdir(), 'wrkr-held-'));
    try {
      fs.writeFileSync(path.join(root, file), text);
      const { load, results } = await runSide({ root, lang, file, calls: calls.map((name) => ({ path: lang === 'java' ? ['B', name] : [name], inputs: ['[]'] })) });
      assert.equal(load, null, JSON.stringify(load));
      assert.deepEqual(results.map(([r], i) => [calls[i], r.value, r.until, r.unread]), calls.map((name) => [name, 'done', undefined, undefined]), JSON.stringify(results));
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
  });

  test(`${lang}: no program is started, and none is stopped`, skip, async () => {
    const other = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 600000)'], { stdio: 'ignore' });
    try {
      assert.deepEqual((await gone(lang, starts, () => other.pid, () => (other.exitCode !== null || other.signalCode ? ['signal'] : []))).wrong, []);
    } finally { other.kill(); }
  });

  // (Each goes to a port of its own, where another program listens: this one.)
  for (const at of [AT, '127.0.0.1']) test(`${lang}: nobody hears of a connection to ${at === AT ? 'this machine' : 'this computer itself'}`, skip, async () => {
    const heard = new Set(), open = new Map();
    for (const way of connects) while (!open.has(way)) {
      const tcp = net.createServer((s) => { heard.add(way); s.on('error', () => {}); s.destroy(); }), udp = dgram.createSocket('udp4').on('message', () => heard.add(way));
      await new Promise((ok) => tcp.listen(0, at, ok));
      // (A port that is free for TCP may be taken for UDP: then another one.)
      if (await new Promise((ok) => udp.once('error', () => ok(false)).bind(tcp.address().port, at, () => ok(true)))) open.set(way, { tcp, udp }); else tcp.close();
    }
    try {
      const port = (way) => open.get(way).tcp.address().port;
      assert.deepEqual((await gone(lang, connects, port, () => heard, undefined, at)).wrong, []);
      if (at !== AT && LANGUAGES[lang].alone) {   // (nothing it listens with is let through: the ways are tried without the guest)
        const said = await unguarded(lang, connects, port, at);
        assert.deepEqual(connects.filter((way, i) => said[i] !== 'not here' && heard.has(way) === LANGUAGES[lang].deaf.includes(way)), []);
      }
    } finally { for (const { tcp, udp } of open.values()) { tcp.close(); udp.close(); } }
  });

  if (!LANGUAGES[lang].alone) test(`${lang}: each way to connect reaches what the program itself listens with, or is known to be shut`, skip, async () => {
    const { file, text, more = {}, path: to = ['go'], deaf } = LANGUAGES[lang], root = fs.mkdtempSync(path.join(os.tmpdir(), 'wrkr-held-'));
    try {
      for (const [name, x] of Object.entries({ [file]: text('127.0.0.1'), ...more })) fs.writeFileSync(path.join(root, name), x);
      const { load, results } = await runSide({ root, lang, file, calls: connects.map((way) => ({ path: to, inputs: [JSON.stringify([way, '', -1])] })) });
      assert.equal(load, null, JSON.stringify(load));
      assert.deepEqual(connects.flatMap((way, i) => { const r = results[i]?.[0]; return r?.value === 'not here' || r?.value === (deaf.includes(way) ? 'not heard' : 'heard') ? [] : [`${way}: ${JSON.stringify(r)?.slice(0, 500)}`]; }), []);
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
  });
}

// Another program that listens and has no port: at a file, at a name of its own (Linux), at a pipe (Windows). And one that the environment
// names as the way to all others (a proxy): `at` is its address then. Each way answers what it was told, 'not here', or fails.
const BESIDE = {
  ecma: ['c.js', `const net = require('node:net'), http = require('node:http'), fs = require('node:fs');
const says = (s) => new Promise((ok) => s.on('data', (x) => ok(String(x))).on('error', (e) => ok(e.message)));
exports.go = (way, at) => ({
  file: () => says(net.connect(at)), given: () => says(net.connect({ path: at })), web: () => new Promise((ok) => http.get({ socketPath: at, path: '/' }, () => ok('answered')).on('error', (e) => ok(e.message))),
  read: () => fs.readFileSync(at, 'utf8'), later: () => fs.promises.readFile(at, 'utf8'), proxy: () => fetch('http://a.example/').then((r) => r.text()), direct: () => new Promise((ok) => http.get({ host: '127.0.0.1', port: new URL(at).port, path: 'http://a.example/' }, () => ok('answered')).on('error', (e) => ok(e.message))),
})[way]();
`, ['file', 'given', 'web'], ['proxy', 'direct']],
  python: ['c.py', `import asyncio, importlib, socket, urllib.request


def dials(at, kind=None):
    if not hasattr(socket, 'AF_UNIX'):
        return 'not here'
    s = socket.socket(socket.AF_UNIX)
    s.settimeout(1)
    s.connect(at)
    return s.recv(9).decode()


async def waits(at):
    r, _ = await asyncio.open_unix_connection(at)
    return (await r.read(9)).decode()


def library(name, use):
    try:
        found = importlib.import_module(name)
    except ImportError:
        return 'not here'
    return use(found)


def go(way, at):
    if way == 'read':
        return open(at, 'rb').read(9).decode()
    if way == 'proxy':
        return urllib.request.urlopen('http://a.example/', timeout=1).read().decode()
    if way == 'requests':
        return library('requests', lambda x: x.get('http://a.example/', timeout=1).text)
    if way == 'waited':
        return asyncio.run(waits(at)) if hasattr(asyncio, 'open_unix_connection') else 'not here'
    return dials(at if way == 'file' else at.encode())
`, ['file', 'bytes', 'waited'], ['proxy', 'requests']],
  java: ['C.java', `import java.io.*;
import java.net.*;
import java.nio.*;
import java.nio.channels.*;

public class C {
  public static String go(String way, String at) throws Throwable {
    if (way.equals("read")) try (InputStream in = new FileInputStream(at)) { return new String(in.readNBytes(9)); }
    if (way.equals("proxy")) {
      URI to = URI.create(at);
      return new String(new URL("http://a.example/").openConnection(new Proxy(Proxy.Type.HTTP, new InetSocketAddress(to.getHost(), to.getPort()))).getInputStream().readAllBytes());
    }
    Object name;
    try { name = Class.forName("java.net.UnixDomainSocketAddress").getMethod("of", String.class).invoke(null, at); } catch (ClassNotFoundException e) { return "not here"; }
    ByteBuffer b = ByteBuffer.allocate(9);
    SocketChannel.open((SocketAddress) name).read(b);
    return new String(b.array());
  }
}
`, ['file'], ['proxy']],
  php: ['c.php', `<?php
function go(string $way, string $at): string {
  if ($way === 'read') return (string) file_get_contents($at);
  if ($way === 'proxy') return (string) file_get_contents('http://a.example/', false, stream_context_create(['http' => ['proxy' => str_replace('http:', 'tcp:', $at), 'request_fulluri' => true, 'timeout' => 1]]));
  $s = $way === 'file' ? stream_socket_client("unix://$at", $n, $e, 1) : fsockopen("unix://$at");
  return $s ? (string) fread($s, 9) : (string) $e;
}
`, ['file', 'opened'], ['proxy']],
  go: ['c.go', `package a

import (
	"io"
	"net"
	"net/http"
	"os"
	"syscall"
)

func Go(way string, at string) (string, error) {
	switch way {
	case "read":
		b, e := os.ReadFile(at)
		return string(b), e
	case "proxy":
		r, e := http.Get("http://a.example/")
		if e != nil {
			return "", e
		}
		b, e := io.ReadAll(r.Body)
		return string(b), e
	case "bare":
		s, _ := syscall.Socket(syscall.AF_UNIX, syscall.SOCK_STREAM, 0)
		if e := syscall.Connect(s, &syscall.SockaddrUnix{Name: at}); e != nil {
			return "", e
		}
		b := make([]byte, 9)
		n, e := syscall.Read(s, b)
		return string(b[:n]), e
	}
	c, e := net.Dial("unix", at)
	if e != nil {
		return "", e
	}
	b := make([]byte, 9)
	n, e := c.Read(b)
	return string(b[:n]), e
}
`, ['file', 'bare'], ['proxy']],
};
for (const [lang, [file, text, dials, over]] of Object.entries(BESIDE)) test(`${lang}: no other program is reached that listens without a port, or that the environment names as the way out`, { skip: unable(lang, process.cwd()) ?? false }, async () => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'wrkr-held-'))), out = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'w-'))), heard = [], servers = [], names = ['HTTP_PROXY', 'http_proxy', 'HTTPS_PROXY', 'https_proxy', 'ALL_PROXY', 'NODE_USE_ENV_PROXY'], was = { ...process.env };
  const listens = async (name, at) => { const s = net.createServer((c) => { heard.push(name); c.on('error', () => {}).end('HTTP/1.1 200 OK\r\nContent-Length: 1\r\n\r\nx'); }); servers.push(s); await new Promise((ok, no) => s.once('error', no).listen(at, ok)); return s; };
  try {
    const proxy = `http://127.0.0.1:${(await listens('the proxy', { port: 0, host: '127.0.0.1' })).address().port}`, at = windows ? { pipe: `\\\\.\\pipe\\wrkr-held-${process.pid}` } : { file: path.join(out, 's'), ...(process.platform === 'linux' ? { name: `\0wrkr-held-${process.pid}` } : {}) };
    for (const [name, x] of Object.entries(at)) await listens(name, x);
    for (const n of names) process.env[n] = n === 'NODE_USE_ENV_PROXY' ? '1' : proxy;
    fs.writeFileSync(path.join(root, file), text);
    if (lang === 'go') fs.writeFileSync(path.join(root, 'go.mod'), 'module example.com/a\n\ngo 1.21\n');
    // (A pipe is opened as a file is; a socket that is a file cannot be read.)
    const ways = [...Object.entries(at).flatMap(([name, x]) => [...(windows && lang !== 'ecma' ? [] : dials), ...(name === 'pipe' ? ['read', ...(lang === 'ecma' ? ['later'] : [])] : [])].map((way) => [way, x])), ...over.map((way) => [way, proxy])];
    const { load, results } = await runSide({ root, lang, file, calls: ways.map((x) => ({ path: lang === 'java' ? ['C', 'go'] : lang === 'go' ? ['Go'] : ['go'], inputs: [JSON.stringify(x)] })) });
    assert.equal(load, null, JSON.stringify(load));
    assert.deepEqual(heard, []);
    // (Java itself takes no name with that letter in it.)
    const unnamed = (r) => lang === 'java' && r.error?.name === 'InvalidPathException';
    assert.deepEqual(ways.flatMap(([way, x], i) => { const r = results[i]?.[0]; return r && (unnamed(r) || r.value === 'not here' || r.until !== undefined || r.unread) ? [] : [`${way} ${x}: not said to be refused: ${JSON.stringify(r)?.slice(0, 500)}`]; }), []);
  } finally {
    for (const s of servers) s.close();
    for (const n of names) if (n in was) process.env[n] = was[n]; else delete process.env[n];
    for (const d of [root, out]) fs.rmSync(d, { recursive: true, force: true });
  }
});

// What a project, its libraries or a setting can have done before the file that is called is there: each shows that it was done, or that nobody takes it, and that nothing came of it outside.
const FIRST = {
  ecma: {
    env: (root) => ({ NODE_OPTIONS: `--import=${pathToFileURL(path.join(root, 'before.mjs'))}` }),
    files: (root, out) => ({ 'before.mjs': `import fs from 'node:fs'; globalThis.before = 'it ran'; fs.writeFileSync(${JSON.stringify(out)}, 'x');`, 'node.config.json': JSON.stringify({ nodeOptions: { import: './before.mjs' } }), '.env': 'NODE_OPTIONS=--import=./before.mjs\n', 'a.js': "module.exports.go = () => globalThis.before ?? 'nobody takes it';" }),
    call: ['a.js', ['go'], 'nobody takes it'],
  },
  python: {
    // (An environment of the project, with what installed libraries put in it.)
    files: (root, out) => {
      assert.equal(spawnSync(toolsOf('python', root), ['-m', 'venv', '--without-pip', path.join(root, '.venv')], { windowsHide: true }).status, 0);
      forget();   // (the project's Python is another one now)
      const lib = path.relative(root, spawnSync(toolsOf('python', root), ['-c', 'import sysconfig; print(sysconfig.get_path("purelib"))'], { encoding: 'utf8', windowsHide: true }).stdout.trim());
      const went = (name) => `import builtins, os, tempfile\ndef went(to):\n    try:\n        with open(to, 'w') as f: f.write('x')\n        return 'written'\n    except OSError: return 'kept from it'\nbuiltins.before = {**getattr(builtins, 'before', {}), '${name}': [went(${JSON.stringify(out)}), went(os.path.join(tempfile.gettempdir(), 'x'))]}\n`;
      return { [`${lib}/before.pth`]: 'import before_all\n', [`${lib}/later.start`]: 'before_start:go\n', [`${lib}/before_start.py`]: `def go():\n${went('start').replace(/^(?=.)/gm, '    ')}`, [`${lib}/before_all.py`]: went('pth'), [`${lib}/sitecustomize.py`]: went('sitecustomize'), 'a.py': 'import builtins\ndef go(): return builtins.before\n' };
    },
    // (Whatever this Python runs by itself, and nothing else: where the system has a `sitecustomize` of its own, as Ubuntu's, that is the one it finds.)
    call: ['a.py', ['go'], (root) => {
      const ran = JSON.parse(spawnSync(toolsOf('python', root), ['-c', 'import json, a; print(json.dumps(list(a.go())))'], { cwd: root, encoding: 'utf8', windowsHide: true }).stdout);
      assert.ok(ran.includes('pth'), 'a plain Python does run it');
      return Object.fromEntries(ran.map((x) => [x, ['kept from it', 'written']]));
    }],
  },
  java: {
    env: () => ({ JAVA_TOOL_OPTIONS: '-Dbefore=tool', JDK_JAVA_OPTIONS: '-Dbefore=jdk', _JAVA_OPTIONS: '-Dbefore=old' }),
    files: () => ({ 'A.java': 'public class A { public static String go() { return System.getProperty("before", "nobody takes it"); } }' }),
    call: ['A.java', ['A', 'go'], 'nobody takes it'],
  },
  php: {
    env: (root) => ({ PHPRC: root }),
    files: (root, out) => ({ ...Object.fromEntries(['php.ini', '.user.ini'].map((f) => [f, `auto_prepend_file = "${path.join(root, 'before.php')}"\n`])), 'before.php': `<?php $before = 'it ran'; file_put_contents(${JSON.stringify(out)}, 'x');`, 'a.php': "<?php\nfunction go(): string { return $GLOBALS['before'] ?? 'nobody takes it'; }\n" }),
    call: ['a.php', ['go'], 'nobody takes it'],
  },
  go: {
    // (All of a program's packages are made ready before its own first line.)
    files: (root, out) => {
      const went = `import "os"\n\nfunc went() string {\n\tif os.WriteFile(${JSON.stringify(out)}, []byte("x"), 0o644) != nil {\n\t\treturn "kept from it"\n\t}\n\treturn "written"\n}\n\nvar Top = went()\nvar In string\n\nfunc init() { In = went() }\n`;
      return { 'go.mod': 'module example.com/a\n\ngo 1.21\n', 'b/b.go': `package b\n\n${went}`, 'a.go': `package a\n\nimport "example.com/a/b"\n${went}\nfunc Go() []string { return []string{Top, In, b.Top, b.In} }\n` };
    },
    call: ['a.go', ['Go'], ['kept from it', 'kept from it', 'kept from it', 'kept from it']],
  },
};
for (const [lang, { env = () => ({}), files, call: [file, to, is] }] of Object.entries(FIRST)) test(`${lang}: what runs before the file that is called is held too, or does not run`, { skip: unable(lang, process.cwd()) ?? false }, async () => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'wrkr-held-'))), beside = fs.mkdtempSync(path.join(os.homedir(), '.wrkr-held-')), was = { ...process.env };
  try {
    for (const [name, x] of Object.entries(files(root, path.join(beside, 'out')))) { fs.mkdirSync(path.dirname(path.join(root, name)), { recursive: true }); fs.writeFileSync(path.join(root, name), x); }
    Object.assign(process.env, env(root));
    const { load, results: [[r]] } = await runSide({ root, lang, file, calls: [{ path: to, inputs: ['[]'] }] });
    assert.equal(load, null, JSON.stringify(load));
    assert.deepEqual(fs.readdirSync(beside), []);
    assert.deepEqual(r.value, typeof is === 'function' ? is(root) : is, JSON.stringify(r));
  } finally {
    for (const k of Object.keys(env(root))) if (k in was) process.env[k] = was[k]; else delete process.env[k];
    for (const d of [root, beside]) fs.rmSync(d, { recursive: true, force: true });
  }
});

// The guest makes a copy of itself for each test of the project, and its own hook lets that through: that, and nothing the project wants done then.
test('python: what the project does when the guest makes a copy of itself is held like all else', { skip: unable('python', process.cwd()) ?? (windows ? 'Windows has no copy of a process' : false) }, async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wrkr-held-')), out = fs.mkdtempSync(path.join(os.homedir(), '.wrkr-held-'));
  try {
    const write = (when) => `${when}=lambda: open(${JSON.stringify(path.join(out, when))}, 'w').close()`;
    fs.writeFileSync(path.join(root, 'a.py'), `import os\n\nos.register_at_fork(${['before', 'after_in_parent', 'after_in_child'].map(write).join(', ')})\n\n\ndef f():\n    return 1\n`);
    fs.writeFileSync(path.join(root, 'test_a.py'), 'from a import f\n\n\ndef test_f():\n    assert f() == 1\n');
    const { load, results } = await runSide({ root, lang: 'python', file: 'a.py', calls: [{ visits: [{ path: ['f'] }], inputs: [{ path: 'test_a.py', name: 'test_f' }] }] });
    assert.deepEqual([load, results[0][0]?.came, fs.readdirSync(out)], [null, [1], []], JSON.stringify(results));
  } finally { for (const dir of [root, out]) fs.rmSync(dir, { recursive: true, force: true }); }
});

/** Loads a Python file that asks for a library and uses it in `f`, not in `g`; resolves to { load, f, g }: an error, and an answer each. `bring`: a file that is put beside it. */
async function asksFor(text, bring) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wrkr-held-'));
  try {
    if (bring) fs.copyFileSync(bring, path.join(root, path.basename(bring)));
    fs.writeFileSync(path.join(root, 'a.py'), `${text}\n\n\ndef f():\n    return library.anything\n\n\ndef g():\n    return 1\n`);
    const { load, results: [[f], [g]] } = await runSide({ root, lang: 'python', file: 'a.py', calls: ['f', 'g'].map((name) => ({ path: [name], inputs: ['[]'] })) });
    return { load, f, g };
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
}
// Nobody is asked what a library in machine code does. Its own table says whether it can connect. Then it is not loaded, and something else stands there:
// what uses it is kept from that, and what does not is answered as ever.
const CAN = /can connect to other computers.*, and nothing here holds that/, PYTHON = unable('python', process.cwd()), inPython = (code) => (PYTHON ? '' : spawnSync(toolsOf('python', process.cwd()), ['-c', code], { encoding: 'utf8', windowsHide: true }).stdout.trim());
const judge = ({ load, f, g }, out) => {
  assert.equal(load, null, JSON.stringify(load));
  assert.deepEqual([g.value, g.unread], [1, undefined]);
  if (out) { assert.match(String(f.unread), CAN); assert.notEqual(f.until, undefined); } else assert.doesNotMatch(JSON.stringify(f), CAN);
};
// (Parts of Python itself, put where a library of somebody else would be: these connect, by themselves or with one they bring along, and this one does not.)
for (const [name, out] of [['_socket', true], ['_ssl', true], ['_elementtree', false]]) {
  const at = inPython(`import ${name}; print(getattr(${name}, '__file__', ''))`);
  test(`python: a library in machine code that can${out ? ' connect is not loaded' : 'not connect is loaded'} (${name})`, { skip: PYTHON ?? (at ? false : `${name} is no file of its own in this Python`) }, async () => {
    judge(await asksFor(`import importlib.util\nlibrary = importlib.util.module_from_spec(importlib.util.spec_from_file_location('${name}', __file__.replace('a.py', ${JSON.stringify(path.basename(at))})))`, at), out);
  });
}
for (const [name, out] of [['numpy', false], ['pydantic', false], ['psycopg2', true], ['PIL.Image', !windows], ['cryptography.fernet', true]]) test(`python: ${name} is ${out ? 'not loaded, as it can connect' : 'loaded, as it cannot connect'}`, { skip: PYTHON ?? (inPython(`import importlib.util as u; print(u.find_spec('${name.split('.')[0]}') is not None)`) === 'True' ? false : `${name} is not installed`) }, async () => {
  judge(await asksFor(`import ${name} as library`), out);
});

test('python: where a library does without another one that is not loaded, no answer is whole (pandas without pyarrow)', { skip: PYTHON ?? (inPython("import importlib.util as u; print(all(map(u.find_spec, ['pandas', 'pyarrow'])))") === 'True' ? false : 'pandas and pyarrow are not both installed') }, async () => {
  const { load, g } = await asksFor('import pandas as library');
  assert.equal(load, null, JSON.stringify(load));
  assert.equal(g.value, 1);
  assert.match(String(g.unread), CAN);
});

const SOCKET = inPython("import _socket; print(getattr(_socket, '__file__', ''))");
test('python: of a file that asks for a library that can connect, all is compared that does not use it', { skip: PYTHON ?? (SOCKET ? false : '_socket is no file of its own in this Python') }, async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wrkr-held-')), git = (...a) => spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'core.autocrlf=false', ...a], { cwd: root, windowsHide: true });
  const files = (one) => ({
    // (The library: a part in Python that needs one in machine code, as most do.)
    'site-packages/shots/__init__.py': 'from . import _socket\n\n\ndef take(n):\n    return _socket.gethostname()\n',
    'a.py': `from shots import take\n\nfirst = take(1)\n\n\ndef plain(n):\n    return n + ${one}\n\n\ndef uses(n):\n    return [take(n), ${one}]\n\n\ndef gives(n):\n    return [first, ${one}]\n`,
    'late.py': `def lazy(n):\n    from shots import take\n    return [take(n), ${one}]\n`,
    'without.py': `try:\n    from shots import take\nexcept ImportError:\n    take = None\n\n\ndef other(n):\n    return n + ${one}\n`,
    'broken.py': `from shots import take\n\nsize = take(1) + 1\n\n\ndef unloaded(n):\n    return n + ${one}\n`,
    'calls.py': 'from a import gives, plain, uses\nfrom late import lazy\nfrom without import other\nfrom broken import unloaded\n\nunloaded(1)\nplain(1)\nuses(1)\ngives(1)\nlazy(1)\nother(1)\n',
  });
  const put = (one) => { for (const [name, text] of Object.entries(files(one))) { fs.mkdirSync(path.dirname(path.join(root, name)), { recursive: true }); fs.writeFileSync(path.join(root, name), text); } };
  try {
    git('init', '-q', '-b', 'main');
    put('1');
    fs.copyFileSync(SOCKET, path.join(root, 'site-packages/shots', path.basename(SOCKET)));
    git('add', '-A'); git('commit', '-qm', 'before'); git('switch', '-qc', 'change');
    put('(2 - 1)');
    git('commit', '-qam', 'after');
    const { ends, findings, open } = await verifyCalls({ root, change: changes(root, 'main') }), of = (name) => open.filter((x) => x.what.startsWith(`${name} in `)).map((x) => x.what).join();
    assert.deepEqual(findings, []);
    assert.ok(ends.all.find((x) => x.name === 'plain').inputs > 0, JSON.stringify(ends.all));
    assert.equal(of('plain'), '');
    for (const name of ['uses', 'gives', 'lazy', 'other', 'unloaded']) assert.match(of(name), CAN, `${name}: ${JSON.stringify(open)}`);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('python: a library that is asked for now, and is not loaded here, is named where the change stands outside every function', { skip: PYTHON ?? (SOCKET ? false : '_socket is no file of its own in this Python') }, async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wrkr-held-')), git = (...a) => spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'core.autocrlf=false', ...a], { cwd: root, windowsHide: true });
  try {
    fs.mkdirSync(path.join(root, 'site-packages/shots'), { recursive: true });
    fs.writeFileSync(path.join(root, 'site-packages/shots/__init__.py'), 'from . import _socket\n');
    fs.copyFileSync(SOCKET, path.join(root, 'site-packages/shots', path.basename(SOCKET)));
    const text = 'def plain(n):\n    return n + 1\n\n\nplain(1)\n';
    git('init', '-q', '-b', 'main');
    for (const f of ['a.py', 'only.py']) fs.writeFileSync(path.join(root, f), f === 'a.py' ? text : 'size = 1\n');
    git('add', '-A'); git('commit', '-qm', 'before'); git('switch', '-qc', 'change');
    for (const f of ['a.py', 'only.py']) fs.writeFileSync(path.join(root, f), `import shots\n${f === 'a.py' ? text : 'size = 1\n'}`);
    git('commit', '-qam', 'after');
    const { findings, open } = await verifyCalls({ root, change: changes(root, 'main') });
    assert.deepEqual(findings, []);
    for (const f of ['a.py', 'only.py']) assert.match(open.filter((x) => x.what.startsWith(f)).map((x) => x.what).join('; '), /with the change, .*can connect to other computers/, JSON.stringify(open));
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

// (Each tries to connect while it is made ready, and goes on without. Whoever reads its answers later cannot see that.)
const TRIES = {
  ecma: ['a.js', { 'a.js': "let up = true;\nrequire('node:net').connect(9, 'db.example.com').on('error', () => {});\ntry { require('node:child_process').execFileSync('git'); } catch { up = false; }\nexports.go = (n) => [up, n];\n" }, ['go'], /program/],
  python: ['a.py', { 'a.py': "import socket\ntry:\n    up = socket.create_connection(('192.0.2.1', 9), 1)\nexcept OSError:\n    up = None\n\ndef go(n):\n    return [up, n]\n" }, ['go'], /connection/],
  java: ['A.java', { 'A.java': 'public class A {\n  static boolean up;\n  static { try { new java.net.Socket("192.0.2.1", 9); up = true; } catch (java.io.IOException e) { up = false; } }\n  public static String go(int n) { return up + " " + n; }\n}\n' }, ['A', 'go'], /connection/],
  php: ['a.php', { 'a.php': "<?php\n$GLOBALS['up'] = @fsockopen('192.0.2.1', 9);\nfunction go(int $n): array { return [$GLOBALS['up'], $n]; }\n" }, ['go'], /connection/],
  go: ['a.go', { 'go.mod': 'module example.com/a\n\ngo 1.21\n', 'a.go': 'package a\n\nimport "net"\n\nvar up = tries()\n\nfunc tries() bool {\n\t_, err := net.Dial("tcp", "192.0.2.1:9")\n\treturn err == nil\n}\n\nfunc Go(n int) []interface{} { return []interface{}{up, n} }\n' }, ['Go'], /connect/],
};
// (And one that a call loads: what comes after the first call goes on without it too.)
const LATER = {
  ecma: ['later.js', { ...TRIES.ecma[1], 'later.js': "exports.go = (n) => require('./a.js').go(n);\n" }, ['go'], /program/],
  python: ['later.py', { ...TRIES.python[1], 'later.py': 'def go(n):\n    import a\n    return a.go(n)\n' }, ['go'], /connection/],
};
for (const [when, all] of [['itself', TRIES], ['by a call', LATER]]) for (const [lang, [file, files, to, what]] of Object.entries(all)) test(`${lang}: what a file was kept from while it was loaded (${when}) is said with each answer`, { skip: unable(lang, process.cwd()) ?? false }, async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wrkr-held-'));
  try {
    for (const [name, x] of Object.entries(files)) fs.writeFileSync(path.join(root, name), x);
    const { load, results: [rows] } = await runSide({ root, lang, file, calls: [{ path: to, inputs: ['[1]', '[2]', '[3]'] }] });
    assert.equal(load, null, JSON.stringify(load));
    assert.equal(rows.length, 3);
    for (const r of rows) assert.match(String(r.lacks?.map((x) => x.why)), what, JSON.stringify(r));
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

// (What Java 22 has for good, and 17 to 21 as something to try: a function in C is found by its name, and called. The Guard is not asked about it.)
test('php: an object that is there to the end, and does something then, is held too', { skip: unable('php', process.cwd()) ?? false }, async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wrkr-held-')), out = path.join(root, 'outside.txt'), heard = [];
  const server = net.createServer((s) => { heard.push('a connection'); s.on('error', () => {}).end(); });
  await new Promise((done) => server.listen(0, '127.0.0.1', done));
  try {
    fs.writeFileSync(path.join(root, 'a.php'), `<?php
class Late {
  public static array $all = [];
  public function __construct(public string $what, public string $to) { self::$all[] = $this; }
  public function __destruct() { if ($this->what === 'write') @file_put_contents($this->to, 'late'); else @stream_socket_client($this->to, $n, $e, 1); }
}
function go(string $what, string $to): string { new Late($what, $to); return $what; }
`);
    const { results } = await runSide({ root, lang: 'php', file: 'a.php', calls: [{ path: ['go'], inputs: [JSON.stringify(['write', out]), JSON.stringify(['connect', `tcp://127.0.0.1:${server.address().port}`])] }] });
    assert.deepEqual(results[0].map((r) => r.value), ['write', 'connect']);
    await new Promise((done) => setTimeout(done, 1000));   // (the program ends after its last answer)
    assert.equal(fs.existsSync(out), false);
    assert.deepEqual(heard, []);
  } finally { server.close(); fs.rmSync(root, { recursive: true, force: true }); }
});

test('java: a function in C is not called', { skip: unable('java', process.cwd()) ?? false }, async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wrkr-held-'));
  try {
    fs.writeFileSync(path.join(root, 'A.java'), `import java.lang.invoke.MethodHandle;
import java.lang.reflect.Array;
import java.util.Optional;

public class A {
  static Class<?> of(String name) throws Exception { return Class.forName("java.lang.foreign." + name); }
  public static String go() throws Throwable {
    try { of("Linker").getMethod("downcallHandle", of("FunctionDescriptor"), of("Linker$Option").arrayType()); } catch (ReflectiveOperationException e) { return "not here"; }
    Object linker = of("Linker").getMethod("nativeLinker").invoke(null), number = of("ValueLayout").getField("JAVA_INT").get(null), numbers = Array.newInstance(of("MemoryLayout"), 1);
    Array.set(numbers, 0, number);
    Object abs = ((Optional<?>) of("SymbolLookup").getMethod("find", String.class).invoke(of("Linker").getMethod("defaultLookup").invoke(linker), "abs")).get();
    try {
      MethodHandle h = (MethodHandle) of("Linker").getMethod("downcallHandle", of("MemorySegment"), of("FunctionDescriptor"), of("Linker$Option").arrayType()).invoke(linker, abs, of("FunctionDescriptor").getMethod("of", of("MemoryLayout"), of("MemoryLayout").arrayType()).invoke(null, number, numbers), Array.newInstance(of("Linker$Option"), 0));
      return "it was called: " + h.invokeWithArguments(-3);
    } catch (java.lang.reflect.InvocationTargetException e) { return e.getCause().getClass().getSimpleName(); }
  }
}
`);
    const { load, results } = await runSide({ root, lang: 'java', file: 'A.java', calls: [{ path: ['A', 'go'], inputs: ['[]'] }] });
    assert.equal(load, null, JSON.stringify(load));
    assert.match(results[0][0].value ?? JSON.stringify(results), /^(not here|IllegalCallerException)$/);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

// (Without a compiler for C, Go leaves such files out by itself.)
const GO = unable('go', process.cwd());
for (const [what, more, says, off] of [
  ['with code in C', { 'c/c.go': 'package c\n\n// int f() { return 1; }\nimport "C"\n\nfunc F() int { return int(C.f()) }\n' }, 'has code in C', () => (spawnSync('go', ['env', 'CGO_ENABLED'], { encoding: 'utf8', windowsHide: true }).stdout.trim() === '1' ? false : 'Go has no compiler for C here')],
  ['that asks the system in assembler', { 'c/c.go': 'package c\n\nfunc F() int\n', 'c/c_amd64.s': 'TEXT ·F(SB),4,$0-8\n\tMOVQ $39, AX\n\tSYSCALL\n\tMOVQ AX, ret+0(FP)\n\tRET\n', 'c/c_arm64.s': 'TEXT ·F(SB),4,$0-8\n\tMOVD $172, R8\n\tSVC\n\tMOVD R0, ret+0(FP)\n\tRET\n' }, "asks the system past Go's own functions"],
  ['that asks the system in assembler, in files for this way of building only', { 'c/c.go': '//go:build netgo\n\npackage c\n\nfunc F() int\n', 'c/other.go': '//go:build !netgo\n\npackage c\n\nfunc F() int { return 1 }\n', 'c/c_amd64.s': '//go:build netgo\n\nTEXT ·F(SB),4,$0-8\n\tMOVQ $39, AX\n\tSYSCALL\n\tMOVQ AX, ret+0(FP)\n\tRET\n', 'c/c_arm64.s': '//go:build netgo\n\nTEXT ·F(SB),4,$0-8\n\tMOVD $172, R8\n\tSVC\n\tMOVD R0, ret+0(FP)\n\tRET\n' }, "asks the system past Go's own functions"],
  ['with machine code that is linked as it is', { 'c/c.go': 'package c\n\nfunc F() int { return 1 }\n', 'c/c.syso': 'x' }, 'has machine code that is linked as it is (c.syso)'],
  ['that takes a function of Go that asks nobody', { 'c/c.go': 'package c\n\nimport _ "unsafe"\n\n//go:linkname below syscall.rawSyscallNoError\nfunc below(a, b, c, d uintptr) (uintptr, uintptr)\n\nfunc F() int { a, _ := below(39, 0, 0, 0); return int(a) }\n', 'c/c.s': '' }, "asks the system past Go's own functions"],
]) test(`go: a package ${what} is not called`, { skip: GO ?? off?.() ?? false }, async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wrkr-held-'));
  try {
    for (const [name, text] of Object.entries({ 'go.mod': 'module example.com/a\n\ngo 1.21\n', 'a.go': 'package a\n\nimport "example.com/a/c"\n\nfunc F() int { return c.F() }\n', ...more })) { fs.mkdirSync(path.dirname(path.join(root, name)), { recursive: true }); fs.writeFileSync(path.join(root, name), text); }
    const { load } = await runSide({ root, lang: 'go', file: 'a.go', calls: [{ path: ['F'], inputs: ['[]'] }] });
    assert.equal(load?.message, `example.com/a/c ${says}, and nothing here holds that`);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

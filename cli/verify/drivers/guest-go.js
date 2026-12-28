// Building the Go guest: it is compiled into the package it calls, through the build's overlay, so nothing is written
// into the project. The overlay adds the guest, a table of what the package gives, and the implementations the guest
// writes for the interfaces that are asked for; it leaves the package's own tests out. It also puts questions into the
// standard library: what time is it, may this file be written, may this address be called, may this program start.

import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { read } from '../../../engine/graph/go.mjs';
import { grammar, kids } from '../../../engine/graph/parse.mjs';
import { scratch } from './scratch.js';

const posix = (p) => p.split(sep).join('/');
const GUEST = fileURLToPath(new URL('./guest.go', import.meta.url));

/** Run a program; { status, out, err }. */
const run = (command, args, { cwd, input = '', env = {}, ms = 300_000 } = {}) => new Promise((done) => {
  const child = spawn(command, args, { cwd, windowsHide: true, env: { ...process.env, ...env } });
  let out = '', err = '';
  const timer = setTimeout(() => child.kill('SIGKILL'), ms);
  child.stdout.on('data', (c) => { out += c; });
  child.stderr.on('data', (c) => { err += c; });
  child.on('error', (e) => { clearTimeout(timer); done({ status: null, out, err: String(e.message) }); });
  child.on('close', (status) => { clearTimeout(timer); done({ status, out, err }); });
  child.stdin.on('error', () => {});
  child.stdin.end(input);
});
// (Nothing is fetched: what the project needs is there, or it cannot be built.)
const ENV = { GOPROXY: 'off', GOFLAGS: '', GOTOOLCHAIN: 'local' };
const go = (args, cwd, input) => run('go', args, { cwd, input, env: ENV });

// Functions of the standard library that change files or start programs, each with the parameters that say what.
const ASK = { OpenFile: [0], Mkdir: [0], Remove: [0], RemoveAll: [0], Rename: [0, 1], Truncate: [0], Symlink: [0, 1], Link: [0, 1], Chmod: [0], Chown: [0], Lchown: [0], Chtimes: [0], StartProcess: [0], OpenRoot: [0], OpenInRoot: [0] };
// The same one step below, where code can go past those. ('/': what is done to an open file, which can be any.)
const BELOW = { Open: [0], Creat: [0], Mkdir: [0], Mkfifo: [0], Mknod: [0], Unlink: [0], Rmdir: [0], Rename: [0, 1], Link: [0, 1], Symlink: [0, 1], Chmod: [0], Chown: [0], Lchown: [0], Truncate: [0], UtimesNano: [0], Utimes: [0], Utime: [0], Exec: [0], ForkExec: [0], StartProcess: [0],
  Openat: ['at', 1], Mkdirat: ['at', 1], Mknodat: ['at', 1], Unlinkat: ['at', 1], Renameat: ['at', 1, 3], Fchmodat: ['at', 1], Fchownat: ['at', 1], Futimesat: ['at', 1],   // (from the folder that is named before the path)
  ...Object.fromEntries(['Fchmod', 'Fchown', 'Futimes', 'Kill', 'Tgkill'].map((f) => [f, '/'])), Connect: 1, Sendto: 3, Sendmsg: 3, SendmsgN: 3, Bind: { file: 1 } };

/** The variables at the top of a Go file, by name. */
const variablesOf = async (text) => (await grammar('go'))(text, (root) => {
  const specs = (n) => (n.type === 'var_spec' ? [n] : ['var_declaration', 'var_spec_list'].includes(n.type) ? kids(n).flatMap(specs) : []);
  return kids(root).flatMap(specs).flatMap((s) => kids(s).filter((x) => x.type === 'identifier' && x.text !== '_').map((x) => x.text));
});

/** The standard library with its questions: { path in GOROOT: path of the copy }. Kept, as it is the same for a toolchain. */
let library;
async function standard(cwd) {
  const [version, root] = (await go(['env', 'GOVERSION', 'GOROOT'], cwd)).out.trim().split(/\r?\n/);
  if (!root) return null;
  const at = join(tmpdir(), `wrkr-go-${createHash('sha1').update(`${version} ${root} ${readFileSync(fileURLToPath(import.meta.url))}`).digest('hex').slice(0, 12)}`), map = {};
  mkdirSync(at, { recursive: true });
  const put = (pkg, name, text) => { const to = join(at, `${pkg.replace('/', '-')}-${name}`); if (!existsSync(to)) writeFileSync(to, text); map[join(root, 'src', pkg, name)] = to; };
  const files = (pkg) => readdirSync(join(root, 'src', pkg)).filter((f) => f.endsWith('.go') && !f.endsWith('_test.go')).map((f) => [f, readFileSync(join(root, 'src', pkg, f), 'utf8')]);
  const found = new Set();
  for (const [name, text] of files('os')) {
    const asked = text.replace(/^func (\w+)\(([^)]*)\) (error|\(\*\w+, error\)) \{/gm, (all, fn, params, gives) => {
      if (!ASK[fn]) return all;
      found.add(fn);
      const names = params.split(',').map((p) => p.trim().split(' ')[0]), nil = gives === 'error' ? '' : 'nil, ';
      const when = fn === 'OpenFile' ? `${names[1]}&(O_WRONLY|O_RDWR|O_CREATE|O_TRUNC|O_APPEND) != 0 && ` : '';
      return `${all}\n${ASK[fn].map((i) => `\tif ${when}WrkrMay != nil && !WrkrMay("${fn}", ${names[i]}) {\n\t\treturn ${nil}&PathError{Op: "${fn.toLowerCase()}", Path: ${names[i]}, Err: ErrPermission}\n\t}\n`).join('')}`;
    }).replace(/^func \(p \*Process\) Signal\(sig Signal\) error \{$/m, (all) => { found.add('Signal'); return `${all}\n\tif WrkrMay != nil && !WrkrMay("Kill", "/") {\n\t\treturn ErrPermission\n\t}`; });
    if (asked !== text) put('os', name, asked);
  }
  for (const [name, text] of files('syscall')) {
    const asked = text.replace(/^func (\w+)\(([^)]*)\) (error|\([^)]*\berr error\)) \{$/gm, (all, fn, params, gives) => {
      const how = BELOW[fn];
      if (how === undefined) return all;
      found.add(fn);
      const names = params.split(',').map((p) => p.trim().split(' ')[0]), end = gives === 'error' ? 'return EPERM' : 'err = EPERM\n\t\treturn';
      const what = how === '/' ? ['"/"'] : typeof how === 'number' ? [`wrkrTo(${names[how]})`] : how.file ? [`wrkrFile(${names[how.file]})`] : how[0] === 'at' ? how.slice(1).map((i) => `wrkrAt(${names[i - 1]}, ${names[i]})`) : how.map((i) => names[i]), flags = { Open: 1, Openat: 2 }[fn], when = flags ? `${names[flags]}&(O_WRONLY|O_RDWR|O_CREAT|O_TRUNC|O_APPEND) != 0 && ` : '';
      return `${all}\n${what.map((x) => `\tif ${when}WrkrMay != nil && !WrkrMay("${fn}", ${x}) {\n\t\t${end}\n\t}`).join('\n')}`;
    });
    if (asked !== text) put('syscall', name, asked);
  }
  put('syscall', 'wrkr.go', `package syscall

// Asked before a file is changed, a program started or stopped, or something sent.
var WrkrMay func(op, what string) bool

// A path that is named from an open folder. From the one the program is in (-100 on Linux), or from the top, it is the path itself; any other folder can be any.
func wrkrAt(dir int, path string) string {
	if dir == -100 || path != "" && path[0] == '/' {
		return path
	}
	return "/"
}

// The file that an address is from the moment somebody listens at it; nothing where it is none.
func wrkrFile(at Sockaddr) string {
	if unix, ok := at.(*SockaddrUnix); ok && unix.Name != "" && unix.Name[0] != '@' && unix.Name[0] != 0 {
		return unix.Name
	}
	return ""
}

func wrkrDigits(n, base int) string {
	const digits = "0123456789abcdef"
	if n < base {
		return digits[n : n+1]
	}
	return wrkrDigits(n/base, base) + digits[n%base:n%base+1]
}

// Where a message goes: an address and a port; nothing where it stays on this machine.
func wrkrTo(to Sockaddr) (at string) {
	switch to := to.(type) {
	case *SockaddrInet4:
		for i, b := range to.Addr {
			if i > 0 {
				at += "."
			}
			at += wrkrDigits(int(b), 10)
		}
		return at + ":" + wrkrDigits(to.Port, 10)
	case *SockaddrInet6:
		for i := 0; i < 16; i += 2 {
			if i > 0 {
				at += ":"
			}
			at += wrkrDigits(int(to.Addr[i])<<8|int(to.Addr[i+1]), 16)
		}
		return "[" + at + "]:" + wrkrDigits(to.Port, 10)
	}
	return ""
}
`);
  put('os', 'wrkr.go', `package os

import "sync"

// Asked before a file is changed or a program started.
var WrkrMay func(op, path string) bool

// The marks (marks.js) that were passed since they were last asked for.
var wrkrRan = map[int]bool{}
var wrkrLock sync.Mutex

func WrkrRan(n int) bool {
	wrkrLock.Lock()
	defer wrkrLock.Unlock()
	wrkrRan[n] = true
	return true
}

func WrkrPassed() (all []int) {
	wrkrLock.Lock()
	defer wrkrLock.Unlock()
	for n := range wrkrRan {
		all = append(all, n)
	}
	wrkrRan = map[int]bool{}
	return
}
`);
  for (const [name, text] of files('net')) {
    const asked = text.replace(/^func \(d \*Dialer\) DialContext\(ctx context\.Context, network, address string\) \(Conn, error\) \{/m, (all) => { found.add('DialContext'); return `${all}\n\tif WrkrMay != nil && !WrkrMay(address) {\n\t\treturn nil, &OpError{Op: "dial", Net: network, Err: errors.New("connection refused (no network while the wrkr calls code)")}\n\t}\n`; })
      .replace(/^func internetSocket\(ctx context\.Context, net string, laddr, raddr sockaddr, .*\{$/m, (all) => { found.add('internetSocket'); return `${all}\n\tif mode == "dial" {\n\t\tif err := wrkrHeld(raddr.String()); err != nil {\n\t\t\treturn nil, err\n\t\t}\n\t}`; })
      .replace(/^func \(c \*(?:UDP|IP)Conn\) (writeTo|writeToAddrPort|writeMsg|writeMsgAddrPort)\(.*\{$/gm, (all, fn) => { found.add(fn); return `${all}\n\tif err := wrkrHeld(addr.String()); err != nil {\n\t\treturn 0, ${fn.startsWith('writeMsg') ? '0, ' : ''}err\n\t}`; })
      .replace(/^func \(r \*Resolver\) dial\(ctx context\.Context, network, server string\) \(Conn, error\) \{$/m, (all) => { found.add('dial'); return `${all}\n\tif WrkrName != nil {\n\t\tWrkrName()\n\t\treturn nil, errors.New("no name is asked for while the wrkr calls code")\n\t}`; });
    if (asked !== text) put('net', name, !asked.includes('errors.New(') || /^\s*"errors"$/m.test(asked) ? asked : asked.replace(/^import \(/m, 'import (\n\t"errors"'));
  }
  put('net', 'wrkr.go', `package net

import "errors"

// Asked before a connection is made; before anything is sent, whichever way the code took; and before a server is asked for a name.
var (
	WrkrMay  func(address string) bool
	WrkrFar  func(address string) bool
	WrkrName func()
)

func wrkrHeld(address string) error {
	if WrkrFar == nil || WrkrFar(address) {
		return nil
	}
	return errors.New("connection refused (no network while the wrkr calls code)")
}
`);
  for (const [name, text] of files('time')) {
    const asked = text.replace(/^func Now\(\) Time \{/m, (all) => { found.add('Now'); return `${all}\n\treturn Unix(0, wrkrRead())\n`; })
      .replace(/^func AfterFunc\(/m, 'func wrkrAfterFunc(').replace(/^func \(t \*Timer\) Stop\(/m, () => { found.add('Stop'); return 'func (t *Timer) wrkrStop('; });
    if (asked !== text) put('time', name, asked);
  }
  put('time', 'wrkr.go', `package time

import (
	"sync"
	"sync/atomic"
)

// The time it is, and by how much it moves on each time it is read.
var wrkrNow, wrkrStep int64 = ${BigInt(Date.UTC(2025, 0, 15, 12)) * 1_000_000n}, 100_000

func wrkrRead() int64 { return atomic.AddInt64(&wrkrNow, atomic.LoadInt64(&wrkrStep)) }

// WrkrSet sets the clock.
func WrkrSet(at, step int64) {
	atomic.StoreInt64(&wrkrNow, at)
	atomic.StoreInt64(&wrkrStep, step)
}

// The functions that wait for their time.
var (
	wrkrMu  sync.Mutex
	wrkrDue = map[*Timer]bool{}
)

func WrkrDue() int {
	wrkrMu.Lock()
	defer wrkrMu.Unlock()
	return len(wrkrDue)
}

// AfterFunc is time.AfterFunc.
func AfterFunc(d Duration, f func()) *Timer {
	wrkrMu.Lock()
	defer wrkrMu.Unlock()
	var t *Timer
	t = wrkrAfterFunc(d, func() {
		wrkrMu.Lock() // (t is there once this can be had)
		delete(wrkrDue, t)
		wrkrMu.Unlock()
		f()
	})
	wrkrDue[t] = true
	return t
}

// Stop is time.Timer.Stop.
func (t *Timer) Stop() bool {
	wrkrMu.Lock()
	delete(wrkrDue, t)
	wrkrMu.Unlock()
	return t.wrkrStop()
}
`);
  // A request is noted whole. (A version of Go that sends it otherwise: then what goes out is not known, and that is said.)
  for (const [name, text] of files('net/http')) {
    const asked = text.replace(/^func \(t \*Transport\) roundTrip\((\w+) \*Request\) \([^)]*\) \{/m, (all, req) => `${all}\n\tif WrkrAsks != nil {\n\t\tWrkrAsks(${req})\n\t}\n`);
    if (asked !== text) put('net/http', name, asked);
  }
  put('net/http', 'wrkr.go', 'package http\n\n// Told of each request before it is sent.\nvar WrkrAsks func(r *Request)\n');
  // Where in memory a thing is differs from run to run: what is printed of it is what the guest says. (A version of Go
  // that writes it otherwise prints the place itself: then the same call answers otherwise each time, and that is said.)
  for (const [name, text] of files('fmt')) {
    const asked = text.replace(/^func \(p \*pp\) fmtPointer\(value reflect\.Value, verb rune\) \{\n[^]*?\n\t\}\n/m, (all) => `${all}\tif WrkrPlace != nil {\n\t\tu = WrkrPlace(u)\n\t}\n`);
    if (asked !== text) put('fmt', name, asked);
  }
  put('fmt', 'wrkr.go', 'package fmt\n\n// Asked for what is printed in place of an address.\nvar WrkrPlace func(at uintptr) uintptr\n');
  // (The first two are of Go 1.24 and later, and not every system has all that stands below.)
  const lost = [...Object.keys(ASK).filter((f) => !/Root$/.test(f)), 'Signal', 'Connect', 'Bind', 'Unlink', 'Exec', 'DialContext', 'internetSocket', 'writeTo', 'writeMsg', 'dial', 'Now', 'Stop'].filter((f) => !found.has(f));
  if (lost.length) throw new Error(`this version of Go (${version}) is not known: ${lost.join(', ')}`);
  return map;
}

const HTTP = `
import (
	wbytes "bytes"
	wfmt "fmt"
	wio "io"
	wnet "net"
	whttp "net/http"
	whttptest "net/http/httptest"
	wreflect "reflect"
	wstrings "strings"
)

func init() {
	whttp.WrkrAsks = func(r *whttp.Request) {
		var body []byte
		if r.Body != nil && r.Body != whttp.NoBody {
			body, _ = wio.ReadAll(r.Body)
			r.Body.Close()
			r.Body = wio.NopCloser(wbytes.NewReader(body))
		}
		wrkrNote("request", r.Method, r.URL.String(), map[string][]string(r.Header), string(body))
		port := r.URL.Port()
		if port == "" { port = map[string]string{"http": "80", "https": "443"}[r.URL.Scheme] }
		wrkrMu.Lock()
		wrkrTold[wnet.JoinHostPort(r.URL.Hostname(), port)] = true
		wrkrMu.Unlock()
	}
	text := func(m wrkrMap, k, or string) string { if s, ok := m[k].(string); ok && s != "" { return s }; return or }
	request := wreflect.TypeOf(whttp.Request{})
	wrkrShapes[request] = wrkrMap{"t": wrkrMap{"fields": 1, "sure": 1}, "k": wrkrMap{"Method": wrkrMap{"t": wrkrMap{"string": 1, "sure": 1}}, "URL": wrkrMap{"t": wrkrMap{"string": 1, "sure": 1}}, "Body": wrkrMap{"t": wrkrMap{"string": 1, "sure": 1}}}}
	wrkrExamples[request] = func(x interface{}) interface{} {
		m, _ := wrkrFields(x)
		method := wstrings.ToUpper(text(m, "Method", "GET"))
		switch method { case "GET", "POST", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS": default: method = "GET" }
		r := whttptest.NewRequest(method, "/", wstrings.NewReader(text(m, "Body", "")))
		if u, err := r.URL.Parse("/" + wstrings.TrimPrefix(text(m, "URL", ""), "/")); err == nil { r.URL = u; r.RequestURI = u.String() }
		return *r
	}
	writer := wreflect.TypeOf((*whttp.ResponseWriter)(nil)).Elem()
	wrkrShapes[writer] = wrkrMap{"t": wrkrMap{"boolean": 1, "sure": 1}}
	wrkrExamples[writer] = func(interface{}) interface{} { return whttptest.NewRecorder() }
	_ = wfmt.Sprint
}
`;

/**
 * The guest for the package of one file, as a program: its path; `marked`: files that are read with marks (marks.js), as { path: text }.
 * Throws when the package does not build.
 */
export async function buildGo(root, file, marked = {}) {
  const dir = resolve(root, dirname(file));
  const listed = await go(['list', '-e', '-json=Name,GoFiles,Imports,TestGoFiles,XTestGoFiles', '.'], dir);
  let about;
  try { about = JSON.parse(listed.out); } catch { throw new Error(`go list: ${listed.err.trim().split('\n')[0] || 'nothing'}`); }
  if (!about.Name) throw new Error(listed.err.trim().split('\n')[0] || 'no Go package here');
  // (C asks nobody. Go's own packages do not need it here.)
  const [inC] = (await go(['list', '-e', '-deps', '-f', '{{if and .CgoFiles (not .Standard)}}{{.ImportPath}}{{end}}', '.'], dir)).out.trim().split(/\s+/);
  if (inC) throw new Error(`${inC} has code in C, and nothing here holds that`);
  library ||= standard(dir);
  const replace = { ...await library };
  const mods = await Promise.all((about.GoFiles ?? []).map((f) => read(f, readFileSync(join(dir, f), 'utf8').replace(/\r\n/g, '\n'))));
  const main = about.Name === 'main', open = (n) => (main ? n !== 'main' && n !== 'init' && n !== '_' : /^\p{Lu}/u.test(n));
  const fns = mods.flatMap((m) => m.fns).filter((f) => open(f.name) && !f.tps?.length), types = mods.flatMap((m) => m.classes).filter((c) => c.kind !== 'interface' && open(c.name) && !c.tps?.length && !c.name.includes('<'));
  // The variables of the package, and those that the packages of the project it uses give out.
  const own = (await Promise.all((about.GoFiles ?? []).map(async (f) => (await variablesOf(readFileSync(join(dir, f), 'utf8'))).map((n) => [n, f])))).flat().map(([n, f]) => ({ name: `${posix(relative(root, join(dir, f)))}: ${n}`, at: n, own: !/^\p{Lu}/u.test(n) }));
  const near = (await go(['list', '-e', '-json=ImportPath,Name,Dir,GoFiles,Module', ...about.Imports ?? []], dir)).out.split(/^(?=\{)/m).filter((x) => x.trim()).map((x) => JSON.parse(x)).filter((p) => about.Imports?.length && p.Module?.Main && p.Name);
  const used = (await Promise.all(near.map(async (p, i) => ({ path: p.ImportPath, as: `w${i}`, vars: (await Promise.all((p.GoFiles ?? []).map(async (f) => (await variablesOf(readFileSync(join(p.Dir, f), 'utf8'))).filter((n) => /^\p{Lu}/u.test(n)).map((n) => ({ name: `${posix(relative(root, join(p.Dir, f)))}: ${n}`, at: `w${i}.${n}`, own: false }))))).flat() })))).filter((p) => p.vars.length);
  const at = scratch('guest-go');
  for (const [i, [p, text]] of Object.entries(marked).entries()) { const to = join(at, `marked${i}.go`); writeFileSync(to, text); replace[resolve(root, p)] = to; }
  const add = (name, text) => { const to = join(at, `${name}.go`); writeFileSync(to, text.replace(/^package guest$/m, `package ${about.Name}`)); replace[join(dir, `wrkr_${name}_test.go`)] = to; };
  add('guest', readFileSync(GUEST, 'utf8'));
  add('table', `package guest\n\nimport wreflect "reflect"\n\nfunc init() {\n${fns.map((f) => `\twrkrFuncs[${JSON.stringify(f.name)}] = ${f.name}\n`).join('')}${types.map((t) => `\twrkrTypes[${JSON.stringify(t.name)}] = wreflect.TypeOf((*${t.name})(nil)).Elem()\n`).join('')}\t_ = wreflect.TypeOf\n}\n`);
  add('world', `package guest\n\nimport wreflect "reflect"\n${used.map((p) => `import ${p.as} ${JSON.stringify(p.path)}\n`).join('')}\nfunc init() {\n${[...own, ...used.flatMap((p) => p.vars)].map((v) => `\twrkrVars = append(wrkrVars, wrkrVar{${JSON.stringify(v.name)}, wreflect.ValueOf(&${v.at}).Elem(), ${v.own}})\n`).join('')}\t_ = wreflect.TypeOf\n}\n`);
  if (about.Imports?.includes('net/http')) add('http', `package guest\n${HTTP}`);
  for (const f of [...about.TestGoFiles ?? [], ...about.XTestGoFiles ?? []]) replace[join(dir, f)] = '';
  const build = async (name) => {
    const overlay = join(at, 'overlay.json'), program = join(at, process.platform === 'win32' ? `${name}.exe` : name);
    writeFileSync(overlay, JSON.stringify({ Replace: replace }));
    const r = await go(['test', '-c', '-vet=off', '-o', program, `-overlay=${overlay}`, '.'], dir);
    if (r.status !== 0) throw new Error(r.err.split('\n').filter((l) => l && !l.startsWith('#')).slice(0, 2).join('; ') || 'it does not build');
    return program;
  };
  const program = await build('guest');
  // The interfaces its functions ask for, implemented by the guest itself; without them it still does the rest.
  const work = join(at, 'own', 'work');
  mkdirSync(work, { recursive: true });
  const said = await run(program, [], { cwd: root, input: `${JSON.stringify({ root, work, most: { parts: 0, letters: 0 } })}\n{"stubs":true}\n`, ms: 30_000 });
  const stubs = said.out.split('\n').map((l) => { try { return JSON.parse(l).stubs; } catch { return null; } }).find(Boolean);
  if (!stubs?.includes('\ntype wrkrStub')) return program;
  add('stubs', stubs);
  try { return await build('guest2'); } catch (e) { if (process.env.WRKR_DEBUG) console.error(`stubs: ${e.message}`); return program; }
}

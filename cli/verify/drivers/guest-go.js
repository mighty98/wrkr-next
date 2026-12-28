// Building the Go guest: it is compiled into the package it calls, through the build's overlay, so nothing is written
// into the project. The overlay adds the guest, a table of what the package gives, and the implementations the guest
// writes for the interfaces that are asked for; it leaves the package's own tests out. It also puts questions into the
// standard library: what time is it, may this file be written, may this address be called, may this program start. Linux only: elsewhere
// there is no such one place where Go goes down to the system.

import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { read } from '../../../engine/graph/go.mjs';
import { field, grammar, kids } from '../../../engine/graph/parse.mjs';
import { scratch } from './scratch.js';

const posix = (p) => p.split(sep).join('/');
const GUEST = fileURLToPath(new URL('./guest.go', import.meta.url));
// (Go's own packages need no C with these. What is looked at has to be what is built.)
const TAGS = '-tags=netgo,osusergo';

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

const words = (text) => text.trim().split(/\s+/);
/**
 * On Linux all of Go goes down to the system through a few functions of its package `syscall`, whichever way code took to them.
 * There stands what is let through, as it reads, concerns this program alone, or goes on with what was opened before.
 */
const LETS = words(`read readv pread64 preadv preadv2 write writev pwrite64 pwritev pwritev2 lseek close close_range dup dup2 dup3 pipe pipe2 ftruncate fallocate fsync fdatasync sync_file_range fadvise64 readahead sendfile splice tee
  vmsplice copy_file_range stat lstat fstat fstatat newfstatat statx statfs fstatfs access faccessat faccessat2 readlink readlinkat getcwd chdir fchdir getdents getdents64 getxattr lgetxattr fgetxattr listxattr llistxattr flistxattr
  inotify_init inotify_init1 inotify_add_watch inotify_rm_watch poll ppoll select pselect6 epoll_create epoll_create1 epoll_ctl epoll_wait epoll_pwait epoll_pwait2 eventfd eventfd2 timerfd_create timerfd_settime timerfd_gettime futex
  nanosleep clock_nanosleep clock_gettime clock_getres gettimeofday time times getpid getppid gettid getuid geteuid getgid getegid getgroups getresuid getresgid getpgid getpgrp getsid getpriority getrusage getrlimit setrlimit uname sysinfo
  getcpu sched_yield sched_getaffinity capget umask getrandom mmap munmap mprotect mremap madvise msync mincore mlock munlock mlockall munlockall brk socketpair getsockname getpeername getsockopt listen accept accept4 shutdown recvfrom
  recvmsg recvmmsg wait4 waitid pidfd_open exit exit_group`);
/** The same, where what it is given says so. (A file is opened to be read; a lock is set on one that was opened to be written; a signal 0 only asks; what is sent goes where a connection is.) */
const LETS_WHEN = {
  open: 'a2&(O_WRONLY|O_RDWR|O_CREAT|O_TRUNC) == 0', openat: 'a3&(O_WRONLY|O_RDWR|O_CREAT|O_TRUNC) == 0',
  fcntl: 'a2 <= F_SETFL || a2 >= F_DUPFD_CLOEXEC && a2 <= 1034 || (a2 >= 5 && a2 <= 7 || a2 >= 36 && a2 <= 38) && wrkrWritten(a1)', flock: 'wrkrWritten(a1)',
  ioctl: 'a2 == 0x5401 || a2 == 0x540f || a2 == 0x5413 || a2 == 0x541b',   // (TCGETS, TIOCGPGRP, TIOCGWINSZ, FIONREAD)
  prlimit64: 'a1 == 0', kill: 'a2 == 0', tgkill: 'a3 == 0', pidfd_send_signal: 'a2 == 0',
  socket: 'a1 == AF_UNIX || a1 == AF_INET || a1 == AF_INET6', setsockopt: 'a2 == SOL_SOCKET || a2 == IPPROTO_TCP || a2 == IPPROTO_IPV6 && a3 == IPV6_V6ONLY',
  sendto: 'a5 == 0', sendmsg: '(*Msghdr)(unsafe.Pointer(a2)).Name == nil',
};
/** What is asked for the file or the address it goes to, in the functions of the standard library that call it. (All else is refused, with its name.) */
const ASKS = {
  ...Object.fromEntries(words('openat mkdirat mknodat unlinkat fchmodat fchmodat2 fchownat utimensat futimesat').map((f) => [f, ['At(dirfd, path)']])),
  ...Object.fromEntries(words('linkat renameat renameat2').map((f) => [f, ['At(olddirfd, oldpath)', 'At(newdirfd, newpath)']])), symlinkat: ['oldpath', 'At(newdirfd, newpath)'],
  ...Object.fromEntries(words('truncate utime utimes setxattr removexattr').map((f) => [f, ['path']])), fchmod: ['Opened(fd)'], fchown: ['Opened(fd)'],
  connect: ['To(s, addr, uint32(addrlen))'], sendto: ['To(s, to, uint32(addrlen))'], sendmsg: ['To(s, unsafe.Pointer(msg.Name), msg.Namelen)'], bind: ['File(addr, uint32(addrlen))'],
};
/** System calls that Go's own list does not name yet. (From 424 on they have one number on all processors.) */
const LATER = { amd64: { renameat2: 316, getrandom: 318, memfd_create: 319, execveat: 322, copy_file_range: 326, preadv2: 327, pwritev2: 328, statx: 332 }, arm64: { execveat: 281, copy_file_range: 285, preadv2: 286, pwritev2: 287, statx: 291 } };
const LATEST = { pidfd_send_signal: 424, pidfd_open: 434, close_range: 436, openat2: 437, faccessat2: 439, epoll_pwait2: 441, fchmodat2: 452 };
/** Ways past that place: a system call in machine code of a library's own, or a name of Go's inside that is reached without asking. */
const PAST = { go: /\b(?:Raw)?SyscallNoError\b|^\/\/go:linkname\s+\S+\s+(?:syscall\.(?:raw|wrkr|Wrkr|runtime_|forkAndExec)|(?:internal\/runtime|runtime\/internal)\/syscall)/m, s: /\b(?:SYSCALL|SYSENTER|SVC)\b|\bINT\s+\$0x80|syscall·(?:raw|wrkr|Wrkr|runtime_)|(?:internal|runtime)∕syscall/ };

/** The variables at the top of a Go file, by name. */
const variablesOf = async (text) => (await grammar('go'))(text, (root) => {
  const specs = (n) => (n.type === 'var_spec' ? [n] : ['var_declaration', 'var_spec_list'].includes(n.type) ? kids(n).flatMap(specs) : []);
  return kids(root).flatMap(specs).flatMap((s) => kids(s).filter((x) => x.type === 'identifier' && x.text !== '_').map((x) => x.text));
});

/** A Go file with each text put where it belongs: [[place, text]]; `needs`: does it call the package that is added? */
const putIn = (text, edits) => {
  if (!edits.length) return text;
  let out = '', last = 0;
  for (const [at, more] of edits.sort((a, b) => a[0] - b[0])) { out += text.slice(last, at) + more; last = at; }
  return (out + text.slice(last)).replace(/^package \w+(?!.*import wrkrran)/m, '$&; import wrkrran "os"');
};
/**
 * What the project's code hands to code that is not the project's (guests.js `watches`). A setting of a library, a line for its log: what comes of
 * that nobody here can see, and the answer may be the same all the same. So each function that a library gives out says who called it with what.
 * (What Go's own library does with it is not noted.)
 */
export const saysCalls = async (text, pkg) => putIn(text, await (await grammar('go'))(text, (root) => kids(root).filter((n) => ['function_declaration', 'method_declaration'].includes(n.type)).flatMap((n) => {
  const name = field(n, 'name').text, body = field(n, 'body'), on = field(n, 'receiver'), kind = on && /(\w+)(?:\[.*\])?\s*\)$/.exec(on.text)?.[1];
  // (What a `//go:` line says of a function may not hold of a longer one.)
  if (!body || !/^\p{Lu}/u.test(name) || /\/\/go:\S.*\n$/.test(text.slice(0, n.startIndex))) return [];
  const given = kids(field(n, 'parameters')).filter((p) => /parameter_declaration$/.test(p.type)).flatMap((p) => { const names = kids(p).filter((x) => x.type === 'identifier' && x.id !== field(p, 'type')?.id); return names.length ? names.map((x) => (x.text === '_' ? 'nil' : x.text)) : ['nil']; });
  return [[body.startIndex + 1, ` wrkrran.WrkrIn(${[JSON.stringify(`${kind || pkg}.${name}`), ...given].join(', ')});`]];
})));
/** Each value that a file of the project sets on something is told right after; `libraries`: { path: name } of the packages that are not the project's. */
export const saysSettings = async (text, libraries) => putIn(text, await (await grammar('go'))(text, (root) => {
  const all = (n) => [n, ...kids(n).flatMap(all)], every = all(root), out = [];
  const brought = new Map(every.filter((n) => n.type === 'import_spec').map((n) => { const path = field(n, 'path').text.slice(1, -1); return [field(n, 'name')?.text ?? libraries[path] ?? path.split('/').pop(), path]; }));
  // (Only what can be read once more without doing anything again.)
  const plain = (n) => n.type === 'identifier' || n.type === 'selector_expression' && plain(field(n, 'operand'));
  for (const n of every.filter((x) => ['assignment_statement', 'inc_statement', 'dec_statement'].includes(x.type) && ['block', 'statement_list', 'expression_case', 'default_case', 'type_case', 'communication_case'].includes(x.parent?.type))) {
    const left = field(n, 'left');
    for (const x of (left ? kids(left) : kids(n)).filter((y) => y.type === 'selector_expression' && plain(y))) {
      const on = field(x, 'operand'), path = on.type === 'identifier' ? brought.get(on.text) : undefined;
      if (path === undefined) out.push([n.endIndex, `; wrkrran.WrkrSet(${on.text}, ${JSON.stringify(field(x, 'field').text)}, ${x.text})`]);
      else if (path in libraries) out.push([n.endIndex, `; wrkrran.WrkrSet(nil, ${JSON.stringify(x.text)}, ${x.text})`]);
    }
  }
  return out;
}));

/** The standard library with its questions: { path in GOROOT: path of the copy }. Kept, as it is the same for a toolchain. */
let library;
async function standard(cwd) {
  const [version, root, system, processor] = (await go(['env', 'GOVERSION', 'GOROOT', 'GOOS', 'GOARCH'], cwd)).out.trim().split(/\r?\n/);
  if (!root) return null;
  if (system !== 'linux' || !LATER[processor]) throw new Error(`Go builds for ${system} on ${processor} here, and nothing holds that`);
  const at = join(tmpdir(), `wrkr-go-${createHash('sha1').update(`${version} ${root} ${readFileSync(fileURLToPath(import.meta.url))}`).digest('hex').slice(0, 12)}`), map = {};
  mkdirSync(at, { recursive: true });
  const put = (pkg, name, text) => { const to = join(at, `${pkg.replaceAll('/', '-')}-${name}`); if (!existsSync(to)) writeFileSync(to, text); map[join(root, 'src', pkg, name)] = to; };
  const files = (pkg) => readdirSync(join(root, 'src', pkg)).filter((f) => f.endsWith('.go') && !f.endsWith('_test.go')).map((f) => [f, readFileSync(join(root, 'src', pkg, f), 'utf8')]);
  const found = new Set(), numbers = { ...LATEST, ...LATER[processor] };
  /** The functions that call one of ASKS ask first, and then go down past the gate. `p`: how the package names `syscall`. */
  const asking = (text, p) => text.replace(/^func (\w+)\(([^)]*)\) (\([^)]*\)|error) \{\n([^]*?)^\}$/gm, (all, fn, params, gives, body) => {
    const call = /\bSyscall6?\((?:_?SYS_)?(\w+?)(?:Trap)?,/.exec(body)?.[1].toLowerCase(), what = ASKS[call];
    if (!what) return all;
    found.add(call);
    const no = /\berr error\)/.test(gives) ? `err = ${p}EPERM\n\t\treturn` : `return ${gives === 'error' ? '' : '0, '}${p}EPERM`, when = call === 'openat' ? `flags&(${p}O_WRONLY|${p}O_RDWR|${p}O_CREAT|${p}O_TRUNC) != 0 && ` : '';
    return `func ${fn}(${params}) ${gives} {\n${what.map((x) => `\tif ${when}!${p}WrkrAsk("${call}", ${x.replace(/^(?=[A-Z])/, `${p}Wrkr`)}) {\n\t\t${no}\n\t}\n`).join('')}${body.replace(/\b((?:Raw)?Syscall6?)\(/g, 'Wrkr$1(')}}`;
  });
  for (const [name, text] of files('syscall')) {
    if (name === `zsysnum_linux_${processor}.go`) for (const [, call, n] of text.matchAll(/^\s*SYS_(\w+)\s*=\s*(\d+)$/gm)) numbers[call.toLowerCase()] = Number(n);
    let asked = text;
    if (name === `zsyscall_linux_${processor}.go`) asked = asking(text, '');
    // (Each of the four stands there twice: as everybody knows it, with the question, and without for those that have asked. Nothing in
    // between may grow the stack, as the addresses it was given lead there: so no more is done here than to look at the numbers.)
    if (name === 'syscall_linux.go') asked = text.replace(/((?:^\/\/.*\n)*)^func ((?:Raw)?Syscall(6?))(\(.*?\) \(r1, r2 uintptr, err Errno\) \{\n)([^]*?)^\}$/gm, (all, says, fn, six, head, body) => {
      found.add(fn);
      const below = body.replace(/\bRawSyscall6\(/g, 'WrkrRawSyscall6(');
      return `${says}func ${fn}${head}\tif !wrkrLets(trap, a1, a2, a3, ${six ? 'a5' : '0'}) {\n\t\treturn ^uintptr(0), 0, EPERM\n\t}\n${below}}\n\n${says.replace(/^\/\/go:linkname .*\n/gm, '')}func Wrkr${fn}${head}${below}}`;
    }).replace(/^func (AllThreadsSyscall(6?))\(.*\{$/gm, (all, fn, six) => { found.add(fn); return `${all}\n\tif !wrkrLets(trap, a1, a2, a3, ${six ? 'a5' : '0'}) {\n\t\treturn ^uintptr(0), ^uintptr(0), EPERM\n\t}`; });
    if (name === 'exec_unix.go') asked = text.replace(/^func (forkExec|Exec)\(argv0 string, .*\berr error\) \{$/gm, (all, fn) => { found.add(fn); return `${all}\n\tif !WrkrAsk("program", argv0) {\n\t\terr = EPERM\n\t\treturn\n\t}`; });
    // (net.Interfaces asks the system for the devices of this machine, in a language that could change them too: only this function speaks it.)
    if (name === 'netlink_linux.go') asked = text.replace(/\bSocket\(AF_NETLINK, SOCK_RAW\|SOCK_CLOEXEC, NETLINK_ROUTE\)/, 'wrkrDevices()').replace(/\bSendto\(s, wb, 0, \w+\)/, 'wrkrDevicesAsked(s, wb)');
    if (asked !== text) put('syscall', name, asked);
  }
  put('internal/syscall/unix', 'at.go', asking(files('internal/syscall/unix').find(([name]) => name === 'at.go')?.[1] ?? '', 'syscall.'));
  const named = Object.entries(numbers).sort(([, a], [, b]) => a - b);
  put('syscall', 'wrkr.go', `package syscall

import (
	"sync"
	"unsafe"
)

// Asked before a file is changed, a program started, or something sent. While nobody is there yet the answer is no: all packages of a program
// are made ready before its own first line.
var WrkrMay func(op, what string) bool

// What was refused: by its name, and by its number where nobody can be asked.
var (
	wrkrMu     sync.Mutex
	wrkrFirst  []string
	wrkrPassed [${named.at(-1)[1] + 2}]bool // (the last one: any that has no name here)
	wrkrNames  = [...]string{${named.map(([call, n]) => `${n}: "${call}"`).join(', ')}}
)

func WrkrAsk(op, what string) bool {
	if WrkrMay != nil {
		return WrkrMay(op, what)
	}
	wrkrSay(op)
	wrkrMu.Lock()
	defer wrkrMu.Unlock()
	wrkrFirst = append(wrkrFirst, op+" "+what)
	return false
}

// WrkrRefused gives what was refused since it was last asked: what was asked for while nobody was there, and the names of the system calls.
func WrkrRefused() (first, calls []string) {
	wrkrMu.Lock()
	defer wrkrMu.Unlock()
	first, wrkrFirst = wrkrFirst, nil
	for n := range wrkrPassed {
		if !wrkrPassed[n] {
			continue
		}
		wrkrPassed[n] = false
		if n < len(wrkrNames) && wrkrNames[n] != "" {
			calls = append(calls, wrkrNames[n])
		} else {
			calls = append(calls, "without a name here")
		}
	}
	return
}

// Is it let through as it stands? (LETS and LETS_WHEN in guest-go.js.)
//
//go:nosplit
//go:norace
func wrkrLets(trap, a1, a2, a3, a5 uintptr) bool {
	switch trap {
	case ${[...new Set(LETS.map((call) => numbers[call]).filter((n) => n !== undefined))].sort((a, b) => a - b).join(', ')}:
		return true
${Object.entries(LETS_WHEN).filter(([call]) => numbers[call] !== undefined).map(([call, when]) => `	case ${numbers[call]}: // ${call}
		if ${when} {
			return true
		}
`).join('')}	}
	if trap >= uintptr(len(wrkrPassed)) {
		trap = uintptr(len(wrkrPassed)) - 1
	}
	wrkrPassed[trap] = true
	if WrkrMay == nil && trap < uintptr(len(wrkrNames)) {
		wrkrSay(wrkrNames[trap])
	}
	return false
}

// Was this opened to be written?
//
//go:nosplit
//go:norace
func wrkrWritten(fd uintptr) bool {
	how, _, e := WrkrRawSyscall6(SYS_FCNTL, fd, F_GETFL, 0, 0, 0, 0)
	return e == 0 && how&(O_WRONLY|O_RDWR) != 0
}

// A program that ends before its first line can tell nobody else what it was kept from (guests.js reads that).
//
//go:nosplit
//go:norace
func wrkrSay(what string) {
	for _, x := range [...]string{"\\nwrkr kept it from: ", what, "\\n"} {
		WrkrRawSyscall6(SYS_WRITE, 2, uintptr(unsafe.Pointer(unsafe.StringData(x))), uintptr(len(x)), 0, 0, 0)
	}
}

// A path that is named from an open folder.
func WrkrAt(dir int, path string) string {
	if dir == _AT_FDCWD || path != "" && path[0] == '/' {
		return path
	}
	return WrkrOpened(dir) + "/" + path
}

// The path of what is open under a number; the top of all where it has none.
func WrkrOpened(fd int) string {
	at := make([]byte, 4096)
	if fd < 0 {
		return "/"
	}
	n, err := Readlink("/proc/self/fd/"+wrkrDigits(fd, 10), at)
	if err != nil || n <= 0 || n == len(at) || at[0] != '/' {
		return "/"
	}
	return string(at[:n])
}

func wrkrDigits(n, base int) string {
	const digits = "0123456789abcdef"
	if n < base {
		return digits[n : n+1]
	}
	return wrkrDigits(n/base, base) + digits[n%base:n%base+1]
}

// The file that an address is; nothing where it is none.
func WrkrFile(at unsafe.Pointer, size uint32) string {
	if at == nil || size < 2 || (*RawSockaddr)(at).Family != AF_UNIX {
		return ""
	}
	path, n := (*[108]byte)(unsafe.Pointer(&(*RawSockaddrUnix)(at).Path)), 0
	for n < len(path) && uint32(n)+2 < size && path[n] != 0 {
		n++
	}
	return string(path[:n])
}

// Where something goes: an address and a port (udp: before it when it is a packet), or a file; nothing where it goes nowhere.
func WrkrTo(s int, at unsafe.Pointer, size uint32) (to string) {
	if kind, _ := GetsockoptInt(s, SOL_SOCKET, SO_TYPE); kind != SOCK_STREAM {
		defer func() {
			if to != "" && (*RawSockaddr)(at).Family != AF_UNIX {
				to = "udp:" + to
			}
		}()
	}
	if at == nil || size < 2 {
		return ""
	}
	switch family := (*RawSockaddr)(at).Family; {
	case family == AF_UNIX:
		// (An address without a file can be any program's.)
		if to = WrkrFile(at, size); to == "" {
			to = "/"
		}
		return "file:" + to
	case family == AF_INET && size >= SizeofSockaddrInet4:
		a := (*RawSockaddrInet4)(at)
		for i, b := range a.Addr {
			if i > 0 {
				to += "."
			}
			to += wrkrDigits(int(b), 10)
		}
		return to + ":" + wrkrPort(&a.Port)
	case family == AF_INET6 && size >= SizeofSockaddrInet6:
		a := (*RawSockaddrInet6)(at)
		for i := 0; i < 16; i += 2 {
			if i > 0 {
				to += ":"
			}
			to += wrkrDigits(int(a.Addr[i])<<8|int(a.Addr[i+1]), 16)
		}
		return "[" + to + "]:" + wrkrPort(&a.Port)
	default:
		return "an address of kind " + wrkrDigits(int(family), 10) + ":0"
	}
}

func wrkrPort(at *uint16) string {
	p := (*[2]byte)(unsafe.Pointer(at))
	return wrkrDigits(int(p[0])<<8|int(p[1]), 10)
}

func wrkrDevices() (int, error) {
	s, _, e := WrkrRawSyscall(SYS_SOCKET, AF_NETLINK, SOCK_RAW|SOCK_CLOEXEC, NETLINK_ROUTE)
	if e != 0 {
		return -1, e
	}
	return int(s), nil
}

func wrkrDevicesAsked(s int, question []byte) error {
	to := RawSockaddrNetlink{Family: AF_NETLINK}
	_, _, e := WrkrSyscall6(SYS_SENDTO, uintptr(s), uintptr(unsafe.Pointer(&question[0])), uintptr(len(question)), 0, uintptr(unsafe.Pointer(&to)), SizeofSockaddrNetlink)
	if e != 0 {
		return e
	}
	return nil
}
`);
  put('os', 'wrkr.go', `package os

import "sync"

// The marks (marks.js) that were passed since they were last asked for.
var wrkrRan = map[int]bool{}
var wrkrLock sync.Mutex

func WrkrRan(n int) bool {
	wrkrLock.Lock()
	defer wrkrLock.Unlock()
	wrkrRan[n] = true
	return true
}

// Told of each function of a library that is called, and of each value that is set (guest-go.js saysCalls, saysSettings).
var (
	WrkrCalled  func(name string, with []interface{})
	WrkrChanged func(on interface{}, name string, now interface{})
)

func WrkrIn(name string, with ...interface{}) {
	if WrkrCalled != nil {
		WrkrCalled(name, with)
	}
}

func WrkrSet(on interface{}, name string, now interface{}) {
	if WrkrChanged != nil {
		WrkrChanged(on, name, now)
	}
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
  // (Asked here too: further down nobody knows the name any more, and a name would be asked for.)
  for (const [name, text] of files('net')) {
    const asked = text.replace(/^func \(d \*Dialer\) DialContext\(ctx context\.Context, network, address string\) \(Conn, error\) \{/m, (all) => { found.add('DialContext'); return `${all}\n\tif WrkrMay != nil && !WrkrMay(network, address) {\n\t\treturn nil, &OpError{Op: "dial", Net: network, Err: errors.New("connection refused (no network while the wrkr calls code)")}\n\t}\n`; })
      .replace(/^func \(r \*Resolver\) dial\(ctx context\.Context, network, server string\) \(Conn, error\) \{$/m, (all) => { found.add('dial'); return `${all}\n\tif WrkrName != nil {\n\t\tWrkrName()\n\t\treturn nil, errors.New("no name is asked for while the wrkr calls code")\n\t}`; });
    if (asked !== text) put('net', name, /^\s*"errors"$/m.test(asked) ? asked : asked.replace(/^import \(/m, 'import (\n\t"errors"'));
  }
  put('net', 'wrkr.go', `package net

// Asked before a connection is made, and before a server is asked for a name.
var (
	WrkrMay  func(network, address string) bool
	WrkrName func()
)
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
  const lost = [...words('RawSyscall RawSyscall6 Syscall Syscall6 AllThreadsSyscall AllThreadsSyscall6 forkExec Exec openat mkdirat unlinkat linkat symlinkat renameat fchmodat fchownat utimensat truncate connect sendto sendmsg bind'), 'DialContext', 'dial', 'Now', 'Stop'].filter((f) => !found.has(f));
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

/** Why nothing here holds a package, or null: code in C, or a way past the place where Go's own packages go down to the system. (Go's own do not need C here, see `-tags`.) */
const looked = new Map();
const past = ({ ImportPath: name, Standard: go, Dir: dir, GoFiles = [], SFiles = [], CgoFiles = [], SysoFiles = [] }) => {
  if (go) return name === 'plugin' ? 'it loads code that was built elsewhere (plugin), and nothing here holds that' : null;
  if (CgoFiles.length) return `${name} has code in C, and nothing here holds that`;
  if (SysoFiles.length) return `${name} has machine code that is linked as it is (${SysoFiles[0]}), and nothing here holds that`;
  // (The functions that ask nobody are its own, and it gives them out: who takes them is found by their name.)
  if (name === 'golang.org/x/sys/unix') return null;
  if (!looked.has(dir)) looked.set(dir, [[GoFiles, PAST.go], [SFiles, PAST.s]].some(([names, way]) => names.some((f) => way.test(readFileSync(join(dir, f), 'utf8').replace(way === PAST.s ? /\/\/.*|\/\*[^]*?\*\//g : /$^/, '')))));
  return looked.get(dir) ? `${name} asks the system past Go's own functions, and nothing here holds that` : null;
};

/**
 * The guest for the package of one file, as a program: its path; `marked`: files that are read with marks (marks.js), as { path: text };
 * `watches`: it notes what is handed to code outside the project, unless it does not build with that.
 * Throws when the package does not build.
 */
export async function buildGo(root, file, marked = {}, watches = false) {
  const dir = resolve(root, dirname(file));
  const listed = await go(['list', '-e', TAGS, '-json=Name,GoFiles,Imports,TestGoFiles,XTestGoFiles', '.'], dir);
  let about;
  try { about = JSON.parse(listed.out); } catch { throw new Error(`go list: ${listed.err.trim().split('\n')[0] || 'nothing'}`); }
  if (!about.Name) throw new Error(listed.err.trim().split('\n')[0] || 'no Go package here');
  const deps = (await go(['list', '-e', TAGS, '-deps', '-json=ImportPath,Name,Standard,Dir,GoFiles,Imports,Module,SFiles,CgoFiles,SysoFiles', '.'], dir)).out.split(/^(?=\{)/m).filter((x) => x.trim()).map((x) => JSON.parse(x)), unheld = deps.map(past).find(Boolean);
  if (unheld) throw new Error(unheld);
  library ||= standard(dir);
  const replace = { ...await library };
  const mods = await Promise.all((about.GoFiles ?? []).map((f) => read(f, readFileSync(join(dir, f), 'utf8').replace(/\r\n/g, '\n'))));
  const main = about.Name === 'main', open = (n) => (main ? n !== 'main' && n !== 'init' && n !== '_' : /^\p{Lu}/u.test(n));
  const fns = mods.flatMap((m) => m.fns).filter((f) => open(f.name) && !f.tps?.length), types = mods.flatMap((m) => m.classes).filter((c) => c.kind !== 'interface' && open(c.name) && !c.tps?.length && !c.name.includes('<'));
  // The variables of the package, and those that the packages of the project it uses give out.
  const own = (await Promise.all((about.GoFiles ?? []).map(async (f) => (await variablesOf(readFileSync(join(dir, f), 'utf8'))).map((n) => [n, f])))).flat().map(([n, f]) => ({ name: `${posix(relative(root, join(dir, f)))}: ${n}`, at: n, own: !/^\p{Lu}/u.test(n) }));
  const near = (await go(['list', '-e', TAGS, '-json=ImportPath,Name,Dir,GoFiles,Module', ...about.Imports ?? []], dir)).out.split(/^(?=\{)/m).filter((x) => x.trim()).map((x) => JSON.parse(x)).filter((p) => about.Imports?.length && p.Module?.Main && p.Name);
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
    const r = await go(['test', '-c', '-vet=off', TAGS, '-o', program, `-overlay=${overlay}`, '.'], dir);
    if (r.status !== 0) throw new Error(r.err.split('\n').filter((l) => l && !l.startsWith('#')).slice(0, 2).join('; ') || 'it does not build');
    return program;
  };
  // (Of the libraries, those that the project itself asks for.)
  let program, plain = { ...replace };
  if (watches) {
    const ours = deps.filter((p) => p.Module?.Main && !p.Standard), asked = new Set(ours.flatMap((p) => p.Imports ?? [])), libraries = deps.filter((p) => !p.Standard && !p.Module?.Main && asked.has(p.ImportPath));
    const named = Object.fromEntries(libraries.map((p) => [p.ImportPath, p.Name])), turned = async (p, by) => { for (const f of p.GoFiles ?? []) { const from = join(p.Dir, f), was = readFileSync(replace[from] ?? from, 'utf8'), now = await by(was); if (now !== was) { const to = join(at, `out${Object.keys(replace).length}.go`); writeFileSync(to, now); replace[from] = to; } } };
    for (const p of libraries) await turned(p, (text) => saysCalls(text, p.Name));
    for (const p of ours) await turned(p, (text) => saysSettings(text, named));
    add('watch', `package guest\n\nfunc init() {\n\twrkrLibraries = map[string]bool{${Object.keys(named).map((n) => `${JSON.stringify(n)}: true`).join(', ')}}\n}\n`);
    try { program = await build('guest'); } catch (e) { if (process.env.WRKR_DEBUG) console.error(`watched: ${e.message}`); for (const k of Object.keys(replace)) delete replace[k]; Object.assign(replace, plain); }
  }
  program ??= await build('guest');
  // The interfaces its functions ask for, implemented by the guest itself; without them it still does the rest.
  const work = join(at, 'own', 'work');
  mkdirSync(work, { recursive: true });
  const said = await run(program, [], { cwd: root, input: `${JSON.stringify({ root, work, most: { parts: 0, letters: 0 } })}\n{"stubs":true}\n`, ms: 30_000 });
  const stubs = said.out.split('\n').map((l) => { try { return JSON.parse(l).stubs; } catch { return null; } }).find(Boolean);
  if (!stubs?.includes('\ntype wrkrStub')) return program;
  add('stubs', stubs);
  try { return await build('guest2'); } catch (e) { if (process.env.WRKR_DEBUG) console.error(`stubs: ${e.message}`); return program; }
}

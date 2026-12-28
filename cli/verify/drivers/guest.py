"""The Python guest of the call protocol (guests.js says what it is asked and what it answers).

It loads one module of a checked-out tree, watches what its functions read, gives them functions, calls
them, and writes what came back. It decides nothing: which inputs, which sequences and what a difference
means is worked out in JavaScript, for every language alike.

What it changes in the process, so that two runs of the same code agree and nobody is harmed:
  - the clock moves on by the same each time it is read, and by what is waited; chance and ids come from a seeded generator;
  - a connection goes only to a port that this program itself listens on, and no program is started: all else is refused and noted;
  - whatever else Python asks its audit hook about is refused too, unless it is known to change nothing outside (HARMLESS);
  - a library in machine code that can connect is not loaded, as it asks nobody (WAYS_OUT);
  - files are written only in a folder of its own;
  - what it prints is kept; a module that is not there, or was left out, is replaced by a stand-in.

Standard library only, CPython 3.8 or later.
"""
import sys

sys.dont_write_bytecode = True
if sys.path and sys.path[0]:
    sys.path.pop(0)  # the folder of this file is not the project's

import os
import site

# What the installed libraries have Python do before anything else (a line of a .pth file, a .start file, sitecustomize) is done
# once the guard stands (at_start). So Python is started without it (-S), and only told here where the libraries are.
put_off, starting = [], True


def puts_off(of, name):
    real = getattr(of, name)
    setattr(of, name, lambda *args: put_off.append((real, args)))
    return lambda: setattr(of, name, real)


def before_the_guard(event, args):
    """A Python that does it in another way than those known here ends: nothing would hold it."""
    at = event == 'exec' and starting and getattr(args[0], 'co_filename', '')
    if isinstance(at, str) and not at.startswith(('<frozen ', os.path.dirname(os.__file__) + os.sep)) or at and 'site-packages' in at:
        sys.exit('Python %s runs what the installed libraries want done at its start in a way that is not known here' % sys.version.split()[0])


sys.addaudithook(before_the_guard)
# (Since 3.15 `site` first gathers all of it.)
_places = [(site.StartupState, '_exec_imports'), (site.StartupState, '_execute_start_entrypoints')] if hasattr(site, 'StartupState') else [(site, 'addpackage')]
put_back = [puts_off(*x) for x in (*_places, (site, 'execsitecustomize'), (site, 'execusercustomize'))]
site.main()
starting = False

import ast
import base64
import builtins
import collections.abc
import contextlib
import copyreg
import ctypes
import dataclasses
import datetime
import enum
import faulthandler
import functools
import gc
import hashlib
import http.client
import importlib
import importlib.abc
import importlib.machinery
import importlib.metadata
import importlib.util
import inspect
import io
import itertools
import json
import logging
import mmap
import opcode
import operator
import pathlib
import random
import re
import shutil
import socket
import struct
import sysconfig
import tempfile
import textwrap
import threading
import time
import traceback
import types
import typing
import urllib.parse
import uuid
import weakref
from traceback import walk_tb

real_now = time.monotonic
source, pending = os.dup(0), b''
sink = os.fdopen(os.dup(1), 'wb')
trouble = os.dup(2)
nowhere = os.open(os.devnull, os.O_RDWR)
for fd in (0, 2):   # (what is written to 1 past everything here comes where the answers come, and is seen there)
    os.dup2(nowhere, fd)


lacking = []  # what the next answer cannot have here, in words
left_out = []  # the libraries that were not loaded, in words, and nothing stands in for them (`stands_in`)
without = []  # those of them, and all else, that the project did without while it was loaded: it went another way than elsewhere, so no answer is whole
ran = set()  # the marks (marks.js) that were passed since the last line
restart_marks = None


def write(row):
    if ran and ('input' in row or 'loaded' in row):
        row = {**row, 'ran': sorted(ran)}
    if (without or lacking) and 'input' in row:
        row = {**row, 'lacks': [cut(x) for x in dict.fromkeys(without + lacking)]}
        lacking.clear()
    if ran and restart_marks:
        restart_marks()
    ran.clear()
    send(json.dumps(row, ensure_ascii=True, allow_nan=False).encode('ascii'))


def next_line():
    global pending
    while b'\n' not in pending:
        more = os.read(source, 1 << 16)
        if not more:
            return None
        pending += more
    line, _, pending = pending.partition(b'\n')
    return json.loads(line.decode('utf-8'))


def sender(key):
    """What writes an answer: on a line of its own, behind the key it was given. The code that is called does not get that."""
    def send(line):
        sink.write(b'\n%s %s\n' % (key, line))
        sink.flush()
    return send


job = next_line()
send = sender(job.pop('key').encode('ascii'))
root = os.path.realpath(job['root'])
work = os.path.realpath(job['work'])   # where the calls are made
scratch = os.path.dirname(work)       # the folder of this guest: that one, and what it has as the system's temp folder

# ---- what the code prints ----


class Kept(io.BytesIO):
    """Standard output and error, together, as they come."""

    full = False

    def close(self):
        pass

    def write(self, b):
        self.full = self.full or self.tell() > job['most']['letters']
        return len(b) if reading or self.full else super().write(b)

    def take(self):
        said = self.getvalue().decode('utf-8', 'replace')
        self.seek(0)
        self.truncate()
        full, self.full = self.full, False
        return {**({'printed': said} if said else {}), **({'rest': cut('what it printed is too long to be compared')} if full else {})}


printed = Kept()
sys.stdout = sys.__stdout__ = io.TextIOWrapper(printed, encoding='utf-8', errors='replace', newline='', write_through=True)
sys.stderr = sys.__stderr__ = io.TextIOWrapper(printed, encoding='utf-8', errors='replace', newline='', write_through=True)
sys.stdin = sys.__stdin__ = io.TextIOWrapper(io.BytesIO(b''), encoding='utf-8')
sys.argv = ['wrkr']


# A trace names lines, and those move with every change of a file: an error is printed without it, and without where in
# memory the function was it came from.
def said_plainly(what):
    if what.exc_type is not Stop:
        print('%s: %s' % (what.exc_type.__name__, what.exc_value), file=sys.stderr)


format_trace, traceback.StackSummary.format = traceback.StackSummary.format, lambda self, **_: []
threading.excepthook = sys.unraisablehook = said_plainly

# ---- the same answers from the world on every run ----

START, STEP = job['clock']['at'] / 1000, job['clock']['step'] / 1e6
SEED = job['seed']
waited_for = 0.0   # by the call that is made
clock = begins = START   # begins: what a call finds, once the file is loaded


def now():
    global clock
    clock += STEP
    return clock


real_sleep = time.sleep


def slept(seconds):
    global clock, waited_for
    if job.get('noted') and threading.active_count() > 1:
        real_sleep(seconds)   # (a test waits for what another thread does)
    waited_for += max(0.0, float(seconds))
    clock += max(0.0, float(seconds))


def fixed(real):
    return lambda when=None: real(now() if when is None else when)


time.time = now
time.time_ns = lambda: int(now() * 1e9)
for name in ('monotonic', 'perf_counter', 'process_time', 'thread_time'):
    if hasattr(time, name):
        setattr(time, name, lambda: now() - START + 1000.0)
        setattr(time, name + '_ns', lambda: int((now() - START + 1000.0) * 1e9))
time.sleep = slept
time.gmtime, time.localtime, time.ctime = fixed(time.gmtime), fixed(time.localtime), fixed(time.ctime)
time.asctime = (lambda real: lambda t=None: real(time.localtime() if t is None else t))(time.asctime)
time.strftime = (lambda real: lambda form, t=None: real(form, time.localtime() if t is None else t))(time.strftime)


def give(cls, **methods):
    """Methods of a built-in class, replaced in place: the class stays the one everybody knows."""
    gc.get_referents(cls.__dict__)[0].update(methods)
    ctypes.pythonapi.PyType_Modified(ctypes.py_object(cls))


UTC = datetime.timezone.utc
give(datetime.datetime, now=classmethod(lambda cls, tz=None: cls.fromtimestamp(now(), tz)), today=classmethod(lambda cls: cls.fromtimestamp(now())), utcnow=classmethod(lambda cls: cls.fromtimestamp(now(), UTC).replace(tzinfo=None)))
give(datetime.date, today=classmethod(lambda cls: cls.fromtimestamp(now())))

seed_random = random.Random.seed
dice = random.Random(SEED)
os.urandom = lambda n: bytes(random.Random.getrandbits(dice, 8) for _ in range(n))
random._urandom = os.urandom


def seeded(self, a=None, version=2):
    return seed_random(self, random.Random.getrandbits(dice, 64) if a is None else a, version)


random.Random.seed = seeded
uuid._generate_time_safe = None
uuid._UuidCreate = None
uuid.getnode = lambda *a: 0x02420A000001


def same_again():
    """Chance and the clock from the start, nothing left of the last call: how much of them it used does not matter."""
    global clock, waited_for
    let_go()
    clock, waited_for = begins, 0.0
    handed_over.clear()
    seed_random(dice, SEED)
    seed_random(random._inst, SEED)
    uuid._last_timestamp = None


# ---- what the code may not do ----

asked = []      # what the code asked of the outside: given functions, and the world
MOST_ASKED = 5000
ours = weakref.WeakSet()  # the functions the code was given: nothing in them is unknown
watching = False


def note(name, args):
    if not watching and not reading and len(asked) <= MOST_ASKED:
        asked.append({'call': name, 'with': [ser(a) for a in args]} if len(asked) < MOST_ASKED else cut('what it asked after the first %d questions' % MOST_ASKED))


held_back = []   # the errors that stand for something called code is kept from, while the file is loaded


def loads_a_file():
    """Is a file being loaded, by the one that is called or by a call? Python does that once: what it was kept from then stays so."""
    at = sys._getframe(1)
    while at and not (at.f_code.co_name == '<module>' and at.f_code.co_filename != __file__):
        at = at.f_back
    return at is not None


def held(e, kept):
    """Something is refused: what comes after that, no answer can have (`kept`, in words). Said where it happens among what was asked."""
    if not watching and not reading:
        asked.append({'refused': kept})
        if kept not in lacking:
            lacking.append(kept)
            if loads_a_file():
                without.append(kept)
            send(json.dumps({'refused': kept}).encode('ascii'))
    if held_back is not None:
        held_back.append(e)
    return e


def held_in_loading(e=None):
    """What the loading was kept from, and whether that is what ended it (`e`)."""
    said, seen = [str(x) for x in held_back], []
    while e is not None and not any(e is x for x in seen):
        if any(e is x for x in held_back):
            return said + ['the end of the loading']
        seen.append(e)
        e = e.__cause__ or e.__context__
    return said


fcntl = None
with contextlib.suppress(ImportError):   # (Windows has none)
    import fcntl


def behind(number):
    """The path of what is open under a number, as the system knows it. (Raises where it does not say.)"""
    if sys.platform == 'darwin':
        # (F_GETPATH, which Python has a name for since 3.9)
        return os.fsdecode(fcntl.fcntl(number, 50, bytes(1024)).split(b'\0')[0])
    return os.readlink('/proc/self/fd/%d' % number)


def place(path, folder=None):
    """Where a path leads that starts at an open folder (a number; None, or -1 as Python's hook has it: where the program is)."""
    if isinstance(path, int):
        return behind(path)
    return os.path.join(os.getcwd() if folder in (None, -1) else behind(folder), os.fsdecode(path))


def inside(path, folder=None):
    """Is it in the guest's own folder, by its name and by what it leads to? (A link is followed, or not: what is asked for does not say.)"""
    try:
        at = place(path, folder)
    except OSError:
        return False
    named = os.path.normpath(os.path.join(os.path.realpath(os.path.dirname(at)), os.path.basename(at)))
    # (The project's tests run in a copy of it that is made for them. Which repository that is of is not theirs to say.)
    own = [scratch, root] if job.get('noted') and os.path.normcase(named) != os.path.normcase(os.path.join(root, '.git')) else [scratch]
    return any(all(os.path.normcase(x + os.sep).startswith(os.path.normcase(folder + os.sep)) for x in (named, os.path.realpath(at))) for folder in own)


def only_here(*which):
    """`which`: where the paths stand among what is asked, each with where the open folder stands that it starts at."""
    def check(args):
        for i, *at in which:
            if not inside(args[i], *(args[n] for n in at)):
                note('change a file', args)
                raise held(PermissionError(13, 'Permission denied (the wrkr lets called code write only in its temp folder)', args[i] if isinstance(args[i], int) else os.fsdecode(args[i])), 'what was to be written outside the temp folder')
    return check


def links(args):
    """(What a link leads to is said from where the link lies.)"""
    to, link, folder = args
    only_here((0, 2), (1, 2))((os.path.join(os.path.dirname(os.fsdecode(link)), os.fsdecode(to)), link, folder))


WRITES = os.O_WRONLY | os.O_RDWR | os.O_CREAT | os.O_TRUNC | os.O_APPEND
NOWHERE = os.path.abspath(os.devnull)


def opened(args):
    path, mode, flags = args
    stays_here(args)
    if not isinstance(path, int) and (flags & WRITES if isinstance(flags, int) else mode and re.search('[wax+]', str(mode))) and os.path.abspath(os.fsdecode(path)) != NOWHERE:
        only_here((0,))(args)


def stays_here(args):
    """In Windows a name can lead to another computer (`\\\\name\\share`), or to another program that listens at it (`\\\\.\\pipe\\name`)."""
    if sys.platform != 'win32' or isinstance(args[0], int) or args[0] is None:
        return
    at = os.path.abspath(os.fsdecode(args[0]))
    drive = os.path.splitdrive(at)[0]
    if drive[:2] == '\\\\' and at != NOWHERE and not re.match(r'\\\\\?\\[a-z]:$', drive, re.I) and drive != os.path.splitdrive(root)[0]:
        note('connect', [at])
        raise held(ConnectionRefusedError(111, 'Connection refused (no network while the wrkr calls code)'), TO_HOST % at)


# (A name can be written as an address: its path stands behind the computer, before `?` and `#`, with signs as %20.)
ADDRESS = re.compile('file:(?://[^/]*)?([^?#]*)', re.S)


def may_open(name, uri):
    """May SQLite write to a database of this name? ('' is one that nobody else sees. It can be built to read each name as an address, also when it is not told to with `uri`.)"""
    if name in ('', ':memory:'):
        return
    if not (uri and name.startswith('file:')):
        only_here((0,))((name,))
    address = ADDRESS.match(name)
    if address and urllib.parse.unquote(address[1]) != ':memory:':
        only_here((0,))((re.sub('^/([a-zA-Z]:)', r'\1', urllib.parse.unquote(address[1])),))


ATTACH = 24   # (SQLITE_ATTACH, as sqlite3.h has it: `vacuum into` is one too)


def of_database(theirs, uri):
    """SQLite asks before each thing it does. One of them opens a second file, whatever the words are that lead to it. `theirs`: whom the project wants to be asked."""
    def asked_by_it(action, one, *more):
        if action == ATTACH:
            if one is None:
                raise held(PermissionError(13, 'Permission denied (the wrkr is not told which database this is)'), 'what comes of a database that is opened beside the first, with a name that stands not in the statement itself')
            may_open(one, uri)
        return theirs(action, one, *more) if theirs else 0
    return asked_by_it


def held_databases():
    """Every connection to SQLite asks this guest, and after it whom the project names."""
    import _sqlite3
    real, connect = _sqlite3.Connection, _sqlite3.connect

    class Connection(real):
        __slots__ = ('_uri',)
        __module__ = 'sqlite3'

        def __init__(self, database, *args, **kw):
            self._uri = args[6] if len(args) > 6 else kw.get('uri', False)
            may_open(os.fsdecode(database), self._uri)
            super().__init__(database, *args, **kw)
            self.set_authorizer(None)

        def set_authorizer(self, authorizer_callback):
            super().set_authorizer(of_database(authorizer_callback, self._uri))

    def connects(database, *args, **kw):
        if len(args) < 5:   # (the sixth is the class)
            kw.setdefault('factory', Connection)
        return connect(database, *args, **kw)
    _sqlite3.Connection, _sqlite3.connect = Connection, functools.wraps(connect)(connects)


with contextlib.suppress(ImportError):   # (a Python can be built without it)
    held_databases()


def is_local(host):
    host = host.decode('ascii', 'replace') if isinstance(host, bytes) else host
    return host in (None, '', 'localhost', '127.0.0.1', '::1', '0.0.0.0', '::')


dialled = []     # [host, port] of each connection that was asked for: what goes through one is only known of a request
listening = weakref.WeakSet()


def its_own(at, kind=None):
    """Is it a port, or a path, where this program itself listens? (A port it was given is another one each time.) `kind`: of socket."""
    plain = lambda x: os.fsencode(x) if isinstance(x, (str, bytes)) else x
    for s in list(listening):
        with contextlib.suppress(OSError):
            its = s.getsockname()
            if kind in (None, s.type) and (its[1] if isinstance(its, tuple) else plain(its)) == plain(at):
                return True
    return False


def requests_of(cls):
    """A request is noted whole: where to, how, its headers, and what is in it."""
    real = cls.request

    @functools.wraps(real)
    def request(self, method, url, body=None, headers=None, **kw):
        note('request', [method, '%s:%s' % (self.host, 'its own port' if its_own(self.port) else self.port), url, dict(headers or {}), body])
        try:
            return real(self, method, url, body=body, headers={} if headers is None else headers, **kw)
        finally:
            dialled[:] = [x for x in dialled if x[0] != self.host]
    cls.request = request


requests_of(http.client.HTTPConnection)


TO_HOST = 'what comes after a connection to %s, which is refused here'


def connects(args):
    """Only where this program itself listens: at any other place on this computer a proxy can lead out, and a database would be given invented values."""
    by, address = args[0], args[1] if len(args) > 1 else None
    if address is None:   # (what is sent by one that is connected)
        return
    far = isinstance(address, tuple)
    if (is_local(address[0]) and its_own(address[1], getattr(by, 'type', None))) if far else its_own(address):
        if getattr(by, 'type', None) == socket.SOCK_DGRAM:   # (it is given a port of its own now, and can be answered)
            listening.add(by)
        return
    at = address[:2] if far else (address,)
    if not watching:
        dialled.append(at)
    note('connect', at)
    raise held(ConnectionRefusedError(111, 'Connection refused (no network while the wrkr calls code)'), TO_HOST % (at[0] if far and not is_local(at[0]) else ':'.join(str(x) for x in at)))


def looks_up(args):
    if isinstance(args[0], tuple):   # (getnameinfo has a port beside it)
        args = args[0]
    if not is_local(args[0]):
        note('connect', args[:2])
        if not watching and len(args) > 1:
            dialled.append(tuple(args[:2]))
        raise held(socket.gaierror(socket.EAI_NONAME, 'Name or service not known (no network while the wrkr calls code)'), TO_HOST % args[0])


def asked_first(cls, name, address):
    """Python asks a hook only once it has looked up the name, and of what asyncio does on Windows not at all."""
    real = getattr(cls, name)

    @functools.wraps(real)
    def method(self, *args, **kw):
        connects((self, address(args) or kw.get('addr')))
        return real(self, *args, **kw)
    setattr(cls, name, method)


for _name in ('connect', 'connect_ex', 'sendto'):
    asked_first(socket.socket, _name, lambda args: args[-1] if args else None)


def binds(args):
    # (An address that is a path is a file from then on. One that begins with 0 is none.)
    if isinstance(args[1], (str, bytes)) and os.fsencode(args[1])[:1] not in (b'', b'\0'):
        only_here((1,))(args)
    listening.add(args[0])


def starts(args):
    what = args[1] if len(args) > 1 and isinstance(args[1], (list, tuple, str)) else args[0]
    note('start a program', [what])
    raise held(FileNotFoundError(2, 'No such file or directory (the wrkr starts no program for called code)', str(args[0])), 'what comes after a program, which is not started here')


# Nobody is asked what a library in machine code does. But its file has a table of what it takes from others: which functions of
# the system, and which libraries it needs. One that takes a way out to another computer, or needs one that does, is not loaded.

# What sends something to an address, or asks a server for the address of a name: in C, and in Windows, where it can also be named by
# its number, and where WSAIoctl hands out one more. (Not getnameinfo: mostly it only writes an address down, and the table does not say.)
WAYS_OUT = set('''connect connectx sendto sendmsg sendmmsg getaddrinfo gethostbyname gethostbyname_r gethostbyname2 gethostbyname2_r gethostbyaddr gethostbyaddr_r
    res_query res_nquery res_search res_nsearch res_send res_nsend WSAConnect WSAConnectByList WSAConnectByNameA WSAConnectByNameW WSASendTo WSASendMsg WSAIoctl
    GetAddrInfoW GetAddrInfoExA GetAddrInfoExW'''.split()) | {4, 20, 51, 52}
SYSTEM = os.path.normcase(os.path.join(os.environ.get('SystemRoot', '/'), 'System32'))
# Python's own: its sockets do ask the hook. (Where a Python has all of it in one piece, there is no such folder.)
OWN = os.path.dirname(getattr(sys.modules['_ctypes'], '__file__', None) or '')
OWN_NAMES = {os.path.basename(sysconfig.get_config_var(x) or '') for x in ('INSTSONAME', 'LDLIBRARY')}
# Where a library is looked for that is named without its folder, and on Linux the list the system keeps of all it has.
FOLDERS = [os.path.dirname(sys.executable), sys.base_prefix, OWN, SYSTEM] if sys.platform == 'win32' else [
    *filter(None, ':'.join(os.environ.get(x, '') for x in ('LD_LIBRARY_PATH', 'DYLD_LIBRARY_PATH')).split(':')), '/lib', '/usr/lib', '/lib64', '/usr/lib64', '/usr/local/lib', '/opt/homebrew/lib']
LISTED = {}
with contextlib.suppress(OSError), open('/etc/ld.so.cache', 'rb') as _f:
    for _at in _f.read().split(b'\0'):
        if _at.startswith(b'/'):
            LISTED.setdefault(os.path.basename(os.fsdecode(_at)), []).append(os.fsdecode(_at))


def text_at(b, at):
    return b[at:b.find(b'\0', at)].decode('utf-8', 'replace')


def of_linux(b):
    wide, order = b[4] == 2, '<>'[b[5] - 1]
    first, = struct.unpack_from(order + 'IQ'[wide], b, 40 if wide else 32)
    size, count = struct.unpack_from(order + '2H', b, 58 if wide else 46)
    parts = [struct.unpack_from(order + ('2I4Q2I' if wide else '8I'), b, first + size * i) for i in range(count)]
    for _, kind, _, _, at, length, link, _ in parts:
        if kind == 11:   # (its symbols: one that is in no part of this file is taken from another)
            for s in struct.iter_unpack(order + ('I2BH2Q' if wide else '3I2BH'), b[at:at + length]):
                if s[3 if wide else 5] == 0:
                    yield 'takes', text_at(b, parts[link][4] + s[0])
        elif kind == 6:
            for tag, value in struct.iter_unpack(order + ('2Q' if wide else '2I'), b[at:at + length]):
                if tag in (1, 15, 29):
                    yield 'needs' if tag == 1 else 'looks in', text_at(b, parts[link][4] + value)
    if not any(part[1] == 11 for part in parts):
        raise ValueError('it has no table')


def of_mac(b, start=0):
    if b[start:start + 3] == b'\xca\xfe\xba':   # (one for each kind of processor)
        wide = b[start + 3] == 0xbf
        for i in range(struct.unpack_from('>I', b, 4)[0]):
            yield from of_mac(b, struct.unpack_from('>2I2Q2I' if wide else '>5I', b, 8 + (32 if wide else 20) * i)[2])
        return
    if b[start:start + 4] not in (b'\xcf\xfa\xed\xfe', b'\xce\xfa\xed\xfe'):
        raise ValueError('it is of no kind that is known')
    wide = b[start] == 0xcf
    at = start + (32 if wide else 28)
    for _ in range(struct.unpack_from('<I', b, start + 16)[0]):
        kind, length, first, *more = struct.unpack_from('<6I', b, at)
        if kind == 2:
            for name, how, _, _, _ in struct.iter_unpack('<I2BH' + 'IQ'[wide], b[start + first:start + first + more[0] * (16 if wide else 12)]):
                if how & 0xef == 1:
                    yield 'takes', text_at(b, start + more[1] + name).split('$')[0]
        elif kind & 0x7fffffff in (0x0c, 0x18, 0x1c, 0x1f, 0x20, 0x23):
            yield 'looks in' if kind & 0x7fffffff == 0x1c else 'needs', text_at(b, at + first)
        at += length


def of_windows(b):
    head, = struct.unpack_from('<I', b, 60)
    count, size, wide = struct.unpack_from('<H12xH2xH', b, head + 6)
    wide = wide == 0x20b
    parts = [struct.unpack_from('<4I', b, head + 32 + size + 40 * i) for i in range(count)]

    def there(at):
        return [raw + at - begins for length, begins, filled, raw in parts if begins <= at < begins + max(length, filled)][0] if at else None
    # (What it takes at once, and what only when it is first used.)
    for which, step, name, tables in ((1, 20, 3, (0, 4)), (13, 32, 1, (4,))):
        at = there(struct.unpack_from('<I', b, head + (136 if wide else 120) + 8 * which)[0])
        while at and struct.unpack_from('<5I', b, at)[name]:
            entry = struct.unpack_from('<5I', b, at)
            library = text_at(b, there(entry[name])).lower()
            yield 'needs', library
            here = there(next(entry[t] for t in tables if entry[t]))
            while library in ('ws2_32.dll', 'wsock32.dll'):
                symbol, = struct.unpack_from('<' + 'IQ'[wide], b, here)
                if not symbol:
                    break
                yield 'takes', symbol & 0xffff if symbol >> (63 if wide else 31) else text_at(b, there(symbol) + 2)
                here += 8 if wide else 4
            at += step


@functools.lru_cache(maxsize=None)
def in_table(path):
    """Does a library take a way out? What it needs, and where it looks for that: { takes, needs, looks in }."""
    said, here = {'takes': [], 'needs': [], 'looks in': []}, os.path.dirname(path)
    with open(path, 'rb') as f, mmap.mmap(f.fileno(), 0, access=mmap.ACCESS_READ) as b:
        for what, name in (of_linux if b[:4] == b'\x7fELF' else of_windows if b[:2] == b'MZ' else of_mac)(b):
            if what != 'takes':
                for word, folder in (('$ORIGIN', here), ('${ORIGIN}', here), ('@loader_path', here), ('@executable_path', os.path.dirname(sys.executable))):
                    name = name.replace(word, folder)
                said[what].append(name)
            elif (name.lstrip('_') if isinstance(name, str) else name) in WAYS_OUT:
                said[what].append(name)
    return said


is_file = functools.lru_cache(maxsize=None)(os.path.isfile)


def way_out(path):
    """The file that can connect: this one, or a library that comes along with it. None: none of them can."""
    ahead, seen = [(path, [])], set()
    while ahead:
        path, folders = ahead.pop()
        if path in seen or os.path.basename(path) in OWN_NAMES:
            continue
        seen.add(path)
        said, here = in_table(path), os.path.dirname(path)
        if said['takes']:
            return path
        folders = [*folders, *(x for one in said['looks in'] for x in one.split(':'))]
        # (Of Windows itself each is asked for what it takes, and not what it needs: all of it leads to each other.)
        for name in said['needs'] if os.path.normcase(here) != SYSTEM else ():
            name = name[7:] if name.startswith('@rpath/') else name
            ahead += [(x, folders) for x in [*(os.path.join(d, name) for d in [here, *folders, *FOLDERS]), *LISTED.get(name, ())] if is_file(x)]


class LeftOut(ImportError):
    """A library that is not loaded, as nobody would be asked what it does."""

    @property
    def why(self):
        return 'what comes of a library that is not loaded here: %s' % self


def brings_in(args):
    name, path = args[:2]
    if not path or os.path.dirname(path) == OWN:   # (one in Python has no file here)
        return
    try:
        out = way_out(path)
    except (OSError, ValueError, IndexError, struct.error) as e:
        raise left_out_as('%s is in machine code that the wrkr cannot read (%s), so nobody knows whether it can connect to other computers' % (name, e))
    if out:
        raise left_out_as('%s can connect to other computers%s, and nothing here holds that' % (name, '' if out == path else ' through %s' % os.path.basename(out)))


def left_out_as(why):
    left = LeftOut(why)
    left_out.append(left.why)
    if held_back is None:
        held(left, left.why)
    else:
        held_back.append(left)
    return left


its_turn = threading.local()


def itself(event, run):
    """What the guest does itself, and not the code it calls: its hook lets this one event through, once, in this thread."""
    its_turn.event = event
    try:
        return run()
    finally:
        its_turn.event = None


GUARD = {
    'open': opened, 'import': brings_in, 'os.listdir': stays_here, 'os.scandir': stays_here, 'os.add_dll_directory': lambda a: FOLDERS.append(a[0]), 'socket.bind': binds, 'socket.connect': connects, 'socket.sendto': connects, 'socket.sendmsg': connects, 'socket.getaddrinfo': looks_up, 'socket.gethostbyaddr': looks_up, 'socket.getnameinfo': looks_up, 'socket.gethostbyname': looks_up,
    'os.fork': lambda a: starts(['a copy of this program']), 'os.forkpty': lambda a: starts(['a copy of this program']), 'webbrowser.open': starts, 'winreg.ConnectRegistry': lambda a: looks_up(a[:1]), '_winapi.CreateProcess': starts, '_winapi.CopyFile2': only_here((1,)), '_posixsubprocess.fork_exec': starts, 'subprocess.Popen': starts, 'os.system': starts, 'os.exec': starts, 'os.posix_spawn': starts, 'os.spawn': starts, 'os.startfile': starts, 'pty.spawn': starts,
    'os.remove': only_here((0, 1)), 'os.rmdir': only_here((0, 1)), 'os.mkdir': only_here((0, 2)), 'os.rename': only_here((0, 2), (1, 3)), 'os.link': only_here((0, 2), (1, 3)), 'os.symlink': links,
    'os.truncate': only_here((0,)), 'os.chmod': only_here((0, 2)), 'os.chown': only_here((0, 3)), 'os.utime': only_here((0, 3)), 'os.chflags': only_here((0,)), 'os.setxattr': only_here((0,)), 'os.removexattr': only_here((0,)),
}
# (Looked up here, as Python asks its hook when a function of its own library is looked up for the first time. See `stop`.)
_LATER = ctypes.pythonapi.PyThreadState_SetAsyncExc
# What Python asks about that changes nothing outside this program, or only tells of something that is asked about once more when it is done.
HARMLESS = set('''_thread.start_joinable_thread _thread.start_new_thread array.__new__ builtins.breakpoint builtins.id builtins.input builtins.input/result
    code.__new__ compile cpython._PySys_ClearAuditHooks cpython.PyInterpreterState_Clear cpython.run_command cpython.run_file cpython.run_module
    ctypes.addressof ctypes.cdata ctypes.cdata/buffer ctypes.create_string_buffer ctypes.create_unicode_buffer ctypes.get_errno ctypes.get_last_error
    ctypes.set_errno ctypes.set_last_error exec fcntl.fcntl fcntl.flock fcntl.lockf ftplib.connect ftplib.sendcmd function.__new__ gc.get_objects gc.get_referents
    gc.get_referrers glob.glob glob.glob/2 http.client.connect http.client.send imaplib.open imaplib.send marshal.dumps marshal.load marshal.loads
    mmap.__new__ msvcrt.get_osfhandle msvcrt.locking msvcrt.open_osfhandle object.__delattr__ object.__getattr__ object.__setattr__ os._clearenv
    os.chdir os.fwalk os.getxattr os.listdrives os.listmounts os.listvolumes os.listxattr os.lockf os.putenv
    os.unsetenv os.walk pathlib.Path.glob pathlib.Path.rglob pathlib.Path.walk pdb.Pdb pickle.find_class poplib.connect poplib.putline resource.setrlimit setopencodehook
    shutil.chown shutil.copyfile shutil.copymode shutil.copystat shutil.copytree shutil.make_archive shutil.move shutil.rmtree shutil.unpack_archive
    smtplib.connect smtplib.send socket.__new__ socket.gethostname socket.getservbyname socket.getservbyport sqlite3.connect sqlite3.connect/handle sys._current_exceptions
    sys._current_frames sys._getframe sys._getframemodulename sys.addaudithook sys.excepthook sys.monitoring.register_callback
    sys.set_asyncgen_hook_finalizer sys.set_asyncgen_hook_firstiter sys.setprofile sys.settrace sys.unraisablehook telnetlib.Telnet.open
    telnetlib.Telnet.write tempfile.mkdtemp tempfile.mkstemp time.sleep urllib.Request winreg.EnumKey winreg.EnumValue winreg.ExpandEnvironmentStrings
    winreg.OpenKey winreg.OpenKey/result winreg.PyHKEY.Detach winreg.QueryInfoKey winreg.QueryValue'''.split())


def audit(event, args):
    if getattr(its_turn, 'event', None) == event:
        its_turn.event = None   # (what the project wants done at a fork comes after it, and is asked about)
        return
    check = GUARD.get(event)
    if check:
        check(args)
    elif event not in HARMLESS:
        note(event, args)
        raise held(PermissionError(1, 'Operation not permitted (while the wrkr calls code): %s' % event), 'what comes after %s, which is not known to be harmless' % event)


# What Python does without asking its hook, or without saying from which folder.
def replaced(module, name, make):
    with contextlib.suppress(ImportError, AttributeError):
        module = importlib.import_module(module)
        real = getattr(module, name)
        new = functools.wraps(real)(make(real))
        setattr(module, name, new)
        for able in (os.supports_dir_fd, os.supports_fd, os.supports_follow_symlinks):
            if real in able:
                able.add(new)


def refuses(kept):
    def refuse(*args, **kw):
        note(kept, args)
        raise held(PermissionError(1, 'Operation not permitted (while the wrkr calls code): %s' % kept), 'what comes after %s' % kept)
    return lambda real: refuse


def opens(real):
    def open(path, flags, mode=0o777, *, dir_fd=None):
        if dir_fd is None or not flags & WRITES:
            return real(path, flags, mode, dir_fd=dir_fd)
        only_here((0, 1))((path, dir_fd))
        return itself('open', lambda: real(path, flags, mode, dir_fd=dir_fd))
    return open


def makes(real):
    def make(path, *args, dir_fd=None):
        only_here((0, 1))((path, dir_fd))
        return real(path, *args, dir_fd=dir_fd)
    return make


def bases(real):
    def open(path, *args):
        only_here((0,))((path,))
        return real(path, *args)
    return open


for _module in ('os', os.name):   # (the second is where the first has them from)
    replaced(_module, 'open', opens)
    for _name in ('mkfifo', 'mknod'):
        replaced(_module, _name, makes)
    for _name in ('setpriority', 'sched_setaffinity', 'sched_setparam', 'sched_setscheduler'):
        replaced(_module, _name, refuses('a change to how a program runs'))
for _module in ('signal', '_signal'):
    replaced(_module, 'pidfd_send_signal', refuses('a signal, which is not sent here'))
for _module in ('_gdbm', '_dbm'):
    replaced(_module, 'open', bases)
for _name in ('shm_open', 'shm_unlink'):
    replaced('_posixshmem', _name, refuses('a change to memory that programs share'))
replaced('_multiprocessing', 'sem_unlink', refuses('a change to memory that programs share'))
replaced('_posixsubprocess', 'fork_exec', lambda real: lambda *args: starts(args))   # (up to Python 3.13)

sys.addaudithook(audit)

# ---- loading ----

stood_in = []
handed_over = []   # what a stand-in was given: only the library would know what to do with it
at_load = []       # the same, while the file was loaded: it is in every answer after that


def takes(to, *what):
    if not watching and not reading:
        handed_over.append(json.dumps([to, [ser(x) for x in what]], sort_keys=True))


def used(why):
    """A library is used that was left out (`why`; None: it is only not there): nothing after that is what it would be."""
    if why and held_back is None and asked[-1:] != [{'refused': why}]:
        held(None, why)


def part_of(self, name):
    if name.startswith('__') and name.endswith('__'):
        raise AttributeError(name)
    used(self.__dict__.get('__why__'))
    return self.__dict__.setdefault('__parts__', {}).setdefault(name, StandIn('%s.%s' % (self.__name__, name), self.__dict__.get('__why__')))


class StandIn:
    """In place of a module that is not there, or was left out (`why`): whatever is asked of it is another one."""

    def __init__(self, name='?', why=None):
        self.__dict__.update(__name__=name, __why__=why)

    __getattr__ = part_of

    def as_it_was(self, given):
        """What it was given to change, it gives back as it is: later nobody sees that by the thing itself."""
        if self.__why__ and held_back is not None:
            left_out.append(self.__why__)
        return given

    def __setattr__(self, name, value):
        takes('%s.%s =' % (self.__name__, name), value)
        self.__dict__[name] = value

    def __call__(self, *args, **kw):
        takes(self.__name__, args, kw)
        # used as a decorator it gives the function or class back
        return self.as_it_was(args[0]) if len(args) == 1 and not kw and (inspect.isroutine(args[0]) or inspect.isclass(args[0])) else StandIn(self.__name__, self.__why__)

    def __mro_entries__(self, bases):
        return self.as_it_was(() if any(isinstance(b, type) for b in bases) else (object,))

    def __getitem__(self, key):
        takes(self.__name__ + '[]', key)
        return StandIn(self.__name__ + '[]', self.__why__)

    def __setitem__(self, key, value):
        takes(self.__name__ + '[] =', key, value)

    def __iter__(self):
        return iter(())

    def __len__(self):
        return 0

    def __bool__(self):
        return True

    def __enter__(self):
        return self

    def __exit__(self, *exc):
        return False

    def __str__(self):
        return ''

    def __or__(self, other):
        return self

    __ror__ = __or__

    def __repr__(self):
        return '<stand-in>'


def used_by(real):
    @functools.wraps(real)
    def method(self, *args, **kw):
        used(self.__why__)
        return real(self, *args, **kw)
    return method


for _name, _real in list(vars(StandIn).items()):
    if isinstance(_real, types.FunctionType) and _real.__name__ not in ('__init__', 'part_of', 'as_it_was'):
        setattr(StandIn, _name, used_by(_real))


@functools.lru_cache(None)
def in_repo(file):
    if not file:
        return False
    at = os.path.normcase(os.path.realpath(file))
    return at.startswith(os.path.normcase(root + os.sep)) and 'site-packages' not in at and os.path.normcase(os.path.realpath(sys.prefix) + os.sep) not in at


@functools.lru_cache(None)
def expected(file, line):
    """Is this line in a `try` that goes on without the module when it is not there?"""
    try:
        with open(file, 'rb') as f:
            tree = ast.parse(f.read())
    except (OSError, SyntaxError):
        return False
    for n in ast.walk(tree):
        if isinstance(n, ast.Try) and n.body[0].lineno <= line <= n.body[-1].end_lineno:
            for h in n.handlers:
                if h.type is None or any(getattr(x, 'id', getattr(x, 'attr', '')) in ('ImportError', 'ModuleNotFoundError', 'PackageNotFoundError', 'Exception') for x in ast.walk(h.type)):
                    return True
    return False


def wanted():
    """Is it the project's own code that asks, and has it no way to go on without?"""
    frame = sys._getframe(2)
    # (Python's own parts that it carries inside have no file: `site` asks for a `sitecustomize`, which most have not.)
    while frame and ('importlib' in frame.f_code.co_filename or frame.f_code.co_filename == __file__ or frame.f_code.co_filename.startswith('<frozen ')):
        frame = frame.f_back
    return bool(frame) and in_repo(frame.f_code.co_filename) and not expected(frame.f_code.co_filename, frame.f_lineno)


class Missing(importlib.metadata.DistributionFinder, importlib.abc.Loader):
    """Asked last: a module or a package's version nobody has, that the project's own code asks for."""

    def find_spec(self, name, path, target=None):
        above = sys.modules.get(name.rpartition('.')[0])
        if not isinstance(above, StandInModule):
            if not wanted():
                return None
            stood_in.append(name)
        return importlib.machinery.ModuleSpec(name, self, is_package=True)

    def find_distributions(self, context=importlib.metadata.DistributionFinder.Context()):
        return [NotInstalled()] if context.name and wanted() else []

    def create_module(self, spec):
        return StandInModule(spec.name)

    def exec_module(self, module):
        pass


class NotInstalled(importlib.metadata.Distribution):
    def read_text(self, filename):
        return 'Metadata-Version: 2.1\nName: project\nVersion: 0.0.0\n' if filename == 'METADATA' else None

    def locate_file(self, path):
        return path


class StandInModule(types.ModuleType):
    __getattr__ = part_of


if not job.get('noted'):   # (A test runs with what is there.)
    sys.meta_path.append(Missing())


def stands_in(module, before):
    """Does `module` stand in for a library that failed to load? Only where one was left out since (`before`: how many were), and the project asks for it and has no other way."""
    if len(left_out) == before or not wanted():
        return False
    for name in [x for x in vars(module) if not (x.startswith('__') and x.endswith('__'))]:
        delattr(module, name)
    module.__class__, module.__why__ = StandInModule, left_out[before]
    sys.modules[module.__name__] = module   # (one that takes itself away while it is loaded, as cv2 does)
    del left_out[before:]
    return True


create_module = importlib.machinery.ExtensionFileLoader.create_module


def creates(self, spec):
    before, module = len(left_out), types.ModuleType(spec.name)
    try:
        return create_module(self, spec)
    except ImportError:
        if not stands_in(module, before):
            raise
        return module


importlib.machinery.ExtensionFileLoader.create_module = creates


# ---- what the project's code hands to code that is not the project's ----

MOST_NOTED = 5000


class Outward:
    """
    A setting of a library, a line for its log: what comes of that nobody here can see, and the answer may be the same all the same. So where a
    guest is asked for it (`watches`) each call of such code is noted, by its name and with what it was given, and each value that is set on an
    object of somebody else. What Python itself does with values that are read whole anyway is left out. The function is called from where it stands.
    """
    def __init__(self):
        self.on, self.lost, self.notes, self.waiting, self.set, self.named = True, False, [], {}, None, {}

    def whose(self, cls):
        module = getattr(cls, '__module__', None)
        return 'language' if module == 'builtins' else 'own' if cls in (Object, StandIn) or in_repo(getattr(sys.modules.get(module), '__file__', None)) else 'other'

    def of(self, f):
        """Whose function is it: of the project ('own'), of the language, or of somebody else?"""
        f = getattr(f, '__func__', f) if type(f) is types.MethodType else f
        if type(f) is types.FunctionType:
            return 'own' if f.__code__.co_filename == __file__ or in_repo(f.__code__.co_filename) else 'other'
        if type(f) in (types.BuiltinFunctionType, types.MethodWrapperType):
            on = f.__self__
            return self.whose(type(on)) if not isinstance(on, (types.ModuleType, type, type(None))) else self.whose(on) if isinstance(on, type) else 'language' if f.__module__ == 'builtins' else 'other'
        return self.whose(f if isinstance(f, type) else getattr(f, '__objclass__', type(f)))

    def strange(self, v):
        if isinstance(v, types.ModuleType):
            return not in_repo(getattr(v, '__file__', None))
        return v is not os.environ and (self.of(v) if isinstance(v, (type, types.FunctionType)) else self.whose(type(v))) == 'other'

    def add(self, what, given, free=False):
        self.settle()
        if len(self.notes) < MOST_NOTED:
            self.notes.append({'what': what, 'with': given, **({'free': True} if free else {})})
        elif len(self.notes) == MOST_NOTED:
            self.notes.append({'what': '', 'with': [], 'cut': True})

    def settle(self):
        """What was set is read once it is there."""
        at, self.set = self.set, None
        if at:
            on, key, attribute = at
            try:
                now = ser(getattr(on, key) if attribute else on[key])
            except Exception:
                now = {'$': 'gone'}
            self.add('%s.%s' % (self.called(on), key if type(key) is str else ascii(key)), [now], True)

    def called(self, on):
        return getattr(on, '__name__', None) or type(on).__name__

    # (Three steps of one call: the function, what it is given by place, what it is given by name. Between the last two nothing runs.)
    def f(self, site, f):
        self.waiting[id(sys._getframe(1)), site] = f
        return f

    def a(self, site, free, /, *args, **kw):
        f, self.named[threading.get_ident()] = self.waiting.pop((id(sys._getframe(1)), site)), kw
        if self.on and not reading:
            try:
                whose, on = self.of(f), getattr(f, '__self__', None)
                on = None if isinstance(on, types.ModuleType) else on
                if whose == 'other' or whose == 'language' and any(map(self.strange, [*args, *kw.values(), on])):
                    self.add((self.called(on) + '.' if on is not None else '') + (getattr(f, '__name__', None) or type(f).__name__), [ser(x) for x in args] + ([ser(kw)] if kw else []), free)
            except Exception:
                self.add('a call that cannot be read', [cut('it cannot be read')])
        return args

    def k(self):
        return self.named.pop(threading.get_ident())

    def at(self, on, key):
        if self.on and not reading and self.strange(on):
            self.settle()
            self.set = on, key, True
        return on

    def has(self, site, on):
        self.waiting[id(sys._getframe(1)), site] = on
        return on

    def key(self, site, key):
        on = self.waiting.pop((id(sys._getframe(1)), site))
        if self.on and not reading and self.strange(on):
            self.settle()
            self.set = on, key, False
        return key

    def taken(self):
        """All that was noted since it was last asked."""
        self.settle()
        notes, self.notes = self.notes, []
        return notes


class Watching(ast.NodeTransformer):
    """The code of the project with each of its calls, and each value it sets on an object, going through `_wrkr_out`."""
    site = 0

    def step(self, name, *args):
        return ast.Call(ast.Attribute(ast.Name('_wrkr_out', ast.Load()), name, ast.Load()), list(args), [])

    def visit_Expr(self, node):
        call = node.value.value if isinstance(node.value, ast.Await) else node.value
        if isinstance(call, ast.Call):
            call.free = True
        return self.generic_visit(node)

    def visit_Call(self, node):
        free = getattr(node, 'free', False)
        self.generic_visit(node)
        self.site += 1
        site = ast.Constant(self.site)
        given = self.step('a', site, ast.Constant(free), *node.args)
        given.keywords = node.keywords
        return ast.copy_location(ast.Call(self.step('f', site, node.func), [ast.Starred(given, ast.Load())], [ast.keyword(None, self.step('k'))]), node)

    def visit_Attribute(self, node):
        self.generic_visit(node)
        if not isinstance(node.ctx, ast.Load):
            node.value = ast.copy_location(self.step('at', node.value, ast.Constant(node.attr)), node.value)
        return node

    def visit_Subscript(self, node):
        self.generic_visit(node)
        if not isinstance(node.ctx, ast.Load) and isinstance(node.slice, ast.expr) and not any(isinstance(x, ast.Slice) for x in [node.slice, *getattr(node.slice, 'elts', [])]):
            self.site += 1
            site = ast.Constant(self.site)
            node.value, node.slice = ast.copy_location(self.step('has', site, node.value), node.value), ast.copy_location(self.step('key', site, node.slice), node.slice)
        return node

    # (What stands as a type is read as text by some.)
    def visit_arg(self, node):
        return node

    def visit_AnnAssign(self, node):
        node.target = self.visit(node.target)
        node.value = node.value and self.visit(node.value)
        return node

    def visit_FunctionDef(self, node):
        returns, node.returns = node.returns, None
        self.generic_visit(node)
        node.returns = returns
        return node

    visit_AsyncFunctionDef = visit_FunctionDef


outward = Outward() if job.get('watches') else None
if outward:
    builtins._wrkr_out = outward
    real_get_code = importlib.machinery.SourceFileLoader.get_code

    def with_notes(self, name):
        path = self.get_filename(name)
        if not in_repo(path):
            return real_get_code(self, name)
        # (What cannot be written so is taken as it is, and that nothing is known of it is said.)
        try:
            return compile(ast.fix_missing_locations(Watching().visit(ast.parse(self.get_data(path), path))), path, 'exec', dont_inherit=True)
        except Exception:
            outward.lost = True
            return real_get_code(self, name)
    importlib.machinery.SourceFileLoader.get_code = with_notes


def watch_marks():
    """The instructions of the files with marks that the marks stand for (marks.js) say when they run. Nothing in the code is changed."""
    places = {os.path.normcase(os.path.realpath(os.path.join(root, *p.split('/')))): {tuple(at): n for n, *at in x} for p, x in (job.get('marked') or {}).items()}
    if not places:
        return
    says, tool = sys.monitoring, sys.monitoring.DEBUGGER_ID + 3
    real, kept = importlib.machinery.SourceFileLoader.get_code, {}

    def watch(code, at):
        stand = [(line, column, end, last) for line, end, column, last in code.co_positions()]
        marks = {i * 2: at[p] for i, p in enumerate(stand) if p in at}
        if marks:
            kept[id(code)] = (code, marks)
            says.set_local_events(tool, code, says.events.INSTRUCTION)
        for x in code.co_consts:
            if isinstance(x, types.CodeType):
                watch(x, at)

    def came(code, offset):
        n = kept[id(code)][1].get(offset)
        if n is not None:
            ran.add(n)
        return says.DISABLE   # (not asked again until the next answer is written)

    def get_code(self, name):
        code, at = real(self, name), places.get(os.path.normcase(os.path.realpath(self.get_filename(name))))
        if at and code:
            watch(code, at)
        return code
    says.use_tool_id(tool, 'wrkr')
    says.register_callback(tool, says.events.INSTRUCTION, came)
    importlib.machinery.SourceFileLoader.get_code = get_code
    return says.restart_events


restart_marks = watch_marks()


def source_root(file):
    """The folder a file's package is imported from, and its name from there."""
    folder, parts = os.path.dirname(file), [os.path.splitext(os.path.basename(file))[0]]
    while os.path.exists(os.path.join(folder, '__init__.py')) and folder != root:
        parts.insert(0, os.path.basename(folder))
        folder = os.path.dirname(folder)
    if parts[-1] == '__init__' and len(parts) > 1:
        parts.pop()
    return folder, '.'.join(parts)


def load(path):
    file = os.path.join(root, *path.split('/'))
    folder, name = source_root(file)
    # (Before everything installed: the project itself may be there too.)
    if folder in sys.path[1:]:
        sys.path.remove(folder)
    if folder not in sys.path:
        sys.path.insert(0, folder)
    had = sys.modules.get(name)
    if had is not None and os.path.normcase(os.path.realpath(getattr(had, '__file__', None) or '')) == os.path.normcase(os.path.realpath(file)):
        return had
    # (A folder without an __init__.py may still be a package: then the name is longer.)
    while True:
        try:
            if all(part.isidentifier() for part in name.split('.')) and name not in sys.builtin_module_names:
                got = importlib.import_module(name)
                if os.path.normcase(os.path.realpath(getattr(got, '__file__', None) or '')) == os.path.normcase(os.path.realpath(file)):
                    return got
            if name in sys.modules:
                # (Another module has this name, one of Python's own perhaps: it keeps it.)
                name = os.path.splitext(os.path.relpath(file, root))[0].replace(os.sep, '.')
            spec = importlib.util.spec_from_file_location(name, file)
            got = sys.modules[name] = importlib.util.module_from_spec(spec)
            spec.loader.exec_module(got)
            return got
        except ImportError as e:
            if 'relative import' not in str(e) or os.path.normcase(folder) == os.path.normcase(root):
                raise
            sys.modules.pop(name, None)
            folder, name = os.path.dirname(folder), os.path.basename(folder) + '.' + name
            sys.path.insert(0, folder)


# ---- what came back ----
#
# A value is written whole, as a list of its parts, each once (value.js says how it reads). What is marked as private goes
# aside: what is not the same there is no difference, and is not the same.

MOST = job['most']
hidden = False   # private fields too, as if they were none
reading = False  # while a value is read, what its properties ask or print is not the code's doing


class TooLarge(Exception):
    pass


def cut(why):
    """What takes the place of something that is not told whole: never the same as anything."""
    return {'$': 'more', 'why': why, 'unread': True}


def ser(v):
    """A value as it is told to the one who asks."""
    global reading
    things, at, out, letters, private = [], {}, [], 0, []

    def part(x):
        nonlocal letters
        if x is None or x is True or x is False:
            return x
        kind = type(x)
        if kind is str:
            letters += len(x)
            return x if x.isascii() else x.encode('utf-8', 'backslashreplace').decode('utf-8')
        if kind is int:
            return x if -2 ** 53 <= x <= 2 ** 53 else {'$': 'bigint', 'v': digits(x)}
        if kind is float:
            # (2.0 is not 2, and JSON does not tell them apart.)
            return {'$': str(x)} if x != x or abs(x) == float('inf') or str(x) == '-0.0' else {'$': 'float', 'v': x} if x.is_integer() and abs(x) <= 2 ** 53 else x
        if id(x) not in at:
            at[id(x)] = len(things)
            things.append(x)
        return {'$n': at[id(x)]}
    first = part(v)
    if not isinstance(first, dict):
        return first
    if '$n' not in first:
        return {'$all': [first]}
    was, reading = reading, True
    try:
        for x in things:
            if len(things) > MOST['parts'] or letters > MOST['letters']:
                raise TooLarge
            try:
                out.append(written_as(type(x))(x, part))
                private += [[len(out) - 1, *held] for held in private_of(x)]
            except TooLarge:
                raise
            except Exception:
                out.append({'$': type(x).__name__, 'unread': True})
        return {'$all': out, **({'aside': {'private': whole(private)}} if private else {})}
    except TooLarge:
        return {'$all': [cut('a value too large to be written down')]}
    finally:
        reading = was


def whole(v):
    """A value with its private fields among the others."""
    global hidden
    was, hidden = hidden, True
    try:
        return ser(v)
    finally:
        hidden = was


is_private = lambda k: type(k) is str and k[:1] == '_' and k[:2] != '__'


def private_of(v):
    """What an object holds and marks as its own affair: [(name, value)]."""
    if hidden or isinstance(v, (type, types.ModuleType, BaseException)):
        return []
    if isinstance(v, types.FunctionType):
        return closed_over(v)
    held = getattr(v, '__dict__', None) if '__dict__' in dir(type(v)) else None
    out = {k: x for k, x in held.items() if is_private(k)} if type(held) is dict else {}
    out.update((n, getattr(v, n)) for n in slots_of(type(v)) if is_private(n) and hasattr(v, n))
    if in_repo(getattr(sys.modules.get(type(v).__module__), '__file__', None)):
        out.update((n, says(v, n)) for n in properties_of(type(v)) if is_private(n) and n not in out)
    return sorted(out.items())


def closed_over(fn):
    """What a function of the project holds of the one it was made in: [(name, value)]. (A name that has no value yet is none.)"""
    held = zip(fn.__code__.co_freevars, fn.__closure__ or ()) if in_repo(fn.__code__.co_filename) else ()
    return [(name, cell.cell_contents) for name, cell in held if cell != types.CellType()]


@functools.lru_cache(None)
def slots_of(kind):
    return [n for c in kind.__mro__ for s in [c.__dict__.get('__slots__', ())] for n in ((s,) if isinstance(s, str) else s)]


def digits(x):
    try:
        return str(x)
    except ValueError:  # (Python writes out no more than some thousand digits.)
        return hex(x)


def named(pairs, part):
    """Fields by their names; in pairs when a name is none, or looks like a mark of this protocol."""
    pairs = list(pairs)
    return {part(k): part(x) for k, x in pairs} if all(type(k) is str and k[:1] != '$' for k, _ in pairs) else [[part(k), part(x)] for k, x in pairs]


@functools.lru_cache(None)
def properties_of(kind):
    return [n for c in kind.__mro__ for n, d in vars(c).items() if isinstance(d, (property, functools.cached_property))]


def says(v, name):
    """What a property answers."""
    try:
        return getattr(v, name)
    except Exception as e:
        return 'fails: %s' % e


def fields_of(kind, slots, shown):
    """An object by what it shows: its own fields and slots, and what its properties say; those marked as private stand aside."""
    asked_for = [n for n in properties_of(kind) if n[:1] != '_']

    def fields(v, part):
        out = {k: x for k, x in (getattr(v, '__dict__', None) or {}).items() if type(k) is str and (hidden or not is_private(k))}
        for name in slots:
            if name not in out and (hidden or not is_private(name)) and hasattr(v, name):
                out[name] = getattr(v, name)
        for name in () if hidden or not shown else asked_for:
            if name not in out:
                out[name] = says(v, name)
        fields = named(sorted(out.items()), part)
        return {'$': kind.__name__, 'v': fields} if shown else {'$': 'object', 'v': fields} if isinstance(fields, list) else fields
    return fields


def each(v, part):
    if len(v) > MOST['parts']:
        raise TooLarge
    return [part(x) for x in v]


def table(v, part):
    if len(v) > MOST['parts']:
        raise TooLarge
    return named(dict.items(v), part)


def plain_table(v, part):
    fields = table(v, part)
    return {'$': 'Map', 'v': fields} if isinstance(fields, list) else fields


sorting = 0


def unordered(v, part):
    """The entries of a set, which has no order, always in the same one: by what they are."""
    global sorting
    # (A set in a set in a set: from there on as they come, or one that holds itself would never end.)
    if sorting > 2:
        return each(v, part)
    sorting += 1
    try:
        return each([x for _, x in sorted(((json.dumps(ser(x), sort_keys=True), x) for x in v), key=lambda x: x[0])], part)
    finally:
        sorting -= 1


def made_of(v, part):
    """An object of a library: what Python itself would need to make it again. One that cannot be made again cannot be read."""
    how = v.__reduce_ex__(2)
    if isinstance(how, str):
        return {'$': type(v).__name__, 'v': how}
    maker, args, state, items, pairs = (tuple(how) + (None,) * 5)[:5]
    args = args[1:] if maker in (copyreg.__newobj__, copyreg.__newobj_ex__) else args[2:] if maker is copyreg._reconstructor else args
    held = [*args, *([] if state is None else [state]), *([] if items is None else [list(items)]), *([] if pairs is None else [list(pairs)])]
    return {'$': type(v).__name__, 'v': part(held[0]) if len(held) == 1 else [part(x) for x in held]}


def error_fields(e):
    """What an error carries beside its message."""
    more = {k: x for k, x in sorted(getattr(e, '__dict__', {}).items())}
    if len(e.args) != 1 or type(e.args[0]) is not str:
        more['args'] = list(e.args)
    if e.__cause__ is not None:
        more['cause'] = e.__cause__
    return more


def message_of(e):
    try:
        return str(e)
    except Exception:
        return ''


@functools.lru_cache(None)
def written_as(kind):
    """How values of a class are written: looked up once for each class."""
    name = kind.__name__
    has = lambda *classes: issubclass(kind, classes)
    # (A class made of one of Python's own kinds may have fields beside.)
    beside = lambda v, part: named(((k, x) for k, x in sorted(vars(v).items()) if hidden or not is_private(k)), part) if getattr(v, '__dict__', None) else {}
    as_ = lambda what: lambda v, part: {'$': name, 'v': what(v, part), **({'with': more} if (more := beside(v, part)) else {})}
    if has(StandIn, StandInModule):
        return lambda v, part: cut(v.__dict__['__why__']) if v.__dict__.get('__why__') else {'$': 'stand-in'}
    if has(enum.Enum):
        return lambda v, part: {'$': name, 'v': str(v.name)}
    if has(bytes, bytearray, memoryview):
        return lambda v, part: {'$': 'bytes', **({} if kind is bytes else {'of': name}), 'v': part(base64.b64encode(bytes(v)).decode('ascii'))}
    if has(Object):
        return fields_of(kind, (), False)
    if has(type):
        return lambda v, part: {'$': 'class', 'name': '%s.%s' % (v.__module__, v.__qualname__)}
    function = lambda v, part: {'$': 'function', 'name': '' if '<' in getattr(v, '__qualname__', '<') else v.__name__, **({} if v in ours else {'unread': True})}
    if has(types.FunctionType):
        return lambda v, part: {**function(v, part), **({'v': named(held, part)} if hidden and (held := closed_over(v)) else {})}
    if has(types.MethodType, types.BuiltinFunctionType, types.MethodDescriptorType, types.WrapperDescriptorType, types.MethodWrapperType):
        return function
    if has(types.ModuleType):
        return lambda v, part: {'$': 'module', 'name': v.__name__}
    if has(BaseException):
        return lambda v, part: {'$': 'Error', 'name': name, 'message': part(message_of(v)), **({'with': named(error_fields(v).items(), part)} if error_fields(v) else {})}
    if has(dict):
        return plain_table if kind is dict else as_(table)
    if has(Yielded):
        return lambda v, part: {'$': 'iterator', 'v': each(v, part), **({} if v.gave is None else {'ends': part(v.gave)}), **({} if v.ended else {'rest': cut('what an iterator gives after the first %d' % len(v))})}
    if has(list):
        return each if kind is list else as_(each)
    if has(tuple):
        return as_(lambda v, part: named(((k, getattr(v, k)) for k in v._fields), part) if hasattr(kind, '_fields') else each(v, part))
    if has(set, frozenset):
        return lambda v, part: {'$': 'Set', 'v': unordered(v, part)}
    if has(datetime.date, datetime.time):
        return lambda v, part: {'$': 'Date', 'v': v.isoformat()}
    if has(re.Pattern):
        return lambda v, part: {'$': 'RegExp', 'v': part(v.pattern), 'flags': v.flags}
    if has(re.Match):
        return lambda v, part: {'$': 'Match', 'v': [part(v.re), part(v.string), *(part(x) for x in v.regs)]}
    if has(collections.abc.Awaitable):
        return lambda v, part: {'$': 'Promise', 'unread': True}
    if in_repo(getattr(sys.modules.get(kind.__module__), '__file__', None)) or '__dict__' in dir(kind) and kind.__repr__ is object.__repr__:
        return fields_of(kind, slots_of(kind), True)
    return made_of


def error_of(e):
    more = error_fields(e)
    return {'name': type(e).__name__, 'message': message_of(e), **({'with': ser(more)} if more else {})}


# ---- what the code is given ----

handed = {}


class Object:
    """An object with the fields the code reads."""

    def __init__(self, fields):
        self.__dict__.update(fields)

    def __repr__(self):
        return 'an object with ' + ', '.join(sorted(self.__dict__))

    def __getitem__(self, key):
        try:
            return self.__dict__[key]
        except (KeyError, TypeError):
            raise KeyError(key) from None

    def __setitem__(self, key, value):
        self.__dict__[key] = value

    def __enter__(self):
        return self.__dict__['__enter__']() if '__enter__' in self.__dict__ else self

    def __exit__(self, *exc):
        return False

    async def __aenter__(self):
        got = self.__enter__()
        return await got if inspect.isawaitable(got) else got

    async def __aexit__(self, *exc):
        return False


def handed_as(name, i, so):
    key, n = '%s#%s' % (name, i), 2
    while key in so:
        key, n = '%s#%s.%s' % (name, i, n), n + 1
    return key


def given(spec):
    """A function that notes each call and answers as its input says, the last answer for every call after."""
    name, answers, used = spec['$f'], spec.get('a') or [], [0]

    def answer(x):
        if isinstance(x, dict) and x.get('$throw') == 1:
            raise Exception('%s failed' % name)
        if isinstance(x, dict) and '$later' in x:
            async def later():
                return answer(x['$later'])
            return later()
        return revive(x)

    def fn(*args, **kw):
        x = answers[min(used[0], len(answers) - 1)] if answers else None
        used[0] += 1
        if used[0] > 1000:
            raise Exception('%s was called more than 1000 times' % name)
        note(name, list(args) + ([kw] if kw else []))
        for i, v in list(enumerate(args, 1)) + list(kw.items()):
            if callable(v) and not isinstance(v, type):
                handed[handed_as(name, i, handed)] = v
        return answer(x)
    fn.__name__ = fn.__qualname__ = name
    ours.add(fn)
    return fn


ABSENT = object()  # an argument that is not given

EXAMPLES = {
    'datetime': lambda: datetime.datetime(2025, 1, 15, 12), 'date': lambda: datetime.date(2025, 1, 15), 'time': lambda: datetime.time(12), 'timedelta': lambda: datetime.timedelta(1), 'timezone': lambda: UTC,
}


def an(cls, fields):
    """An object of a class, with these fields. Made as the class says when it says so, else put together."""
    if issubclass(cls, enum.Enum):
        return next(iter(cls))
    if cls.__module__ == 'datetime' and cls.__name__ in EXAMPLES:
        return EXAMPLES[cls.__name__]()
    if fields.keys() >= {p.name for p in params_of(cls) if p.default is p.empty and p.kind in (p.POSITIONAL_OR_KEYWORD, p.KEYWORD_ONLY)}:
        names = {p.name for p in params_of(cls)}
        try:
            made = cls(**{k: v for k, v in fields.items() if k in names})
            for k, v in fields.items():
                if k not in names:
                    setattr(made, k, v)
            return made
        except Exception:
            pass
    try:
        made = cls.__new__(cls)
        for k, v in fields.items():
            object.__setattr__(made, k, v)
        return made
    except Exception:
        return Object(fields)


def class_named(where):
    module, _, name = where.partition(':')
    at = importlib.import_module(module)
    for part in name.split('.'):
        at = getattr(at, part)
    return at


def revive(x):
    if isinstance(x, list):
        return [None if v is ABSENT else v for v in map(revive, x)]
    if not isinstance(x, dict):
        return x
    if x == {'$u': 1}:
        return ABSENT
    if isinstance(x.get('$f'), str):
        return given(x)
    if '$t' in x:
        return tuple(revive(x['$t']))
    if '$b' in x:
        return x['$b'].encode('utf-8', 'surrogateescape')
    if '$s' in x:
        return set(revive(x['$s']))
    if '$m' in x:
        return {revive(k): revive(v) for k, v in x['$m']}
    if '$is' in x or '$o' in x:
        fields = revive(x.get('$o') or {})
        return an(class_named(x['$is']), fields) if '$is' in x else Object(fields)
    return {k: v for k, v in ((k, revive(v)) for k, v in x.items()) if v is not ABSENT}


def arguments(encoded):
    """An encoded list of arguments; those not given stay marked."""
    return [revive(x) for x in (json.loads(encoded) if isinstance(encoded, str) else encoded)]


def params_of(fn):
    try:
        return [p for p in inspect.signature(fn).parameters.values()]
    except (TypeError, ValueError):
        return []


def apply(fn, args):
    """Call with one value per parameter, in the order they are written."""
    params, positional, named = params_of(fn), [], {}
    skipped = False
    for i, value in enumerate(args):
        p = params[i] if i < len(params) else None
        if p is None:
            if value is not ABSENT:
                positional.append(value)
        elif p.kind is p.VAR_POSITIONAL:
            positional.extend(value if isinstance(value, (list, tuple)) else [] if value is ABSENT or value is None else [value])
        elif p.kind is p.VAR_KEYWORD:
            named.update({k: v for k, v in value.items() if isinstance(k, str)} if isinstance(value, dict) else {})
        elif value is ABSENT:
            skipped = True
        elif p.kind is p.KEYWORD_ONLY or skipped and p.kind is p.POSITIONAL_OR_KEYWORD:
            named[p.name] = value
        else:
            positional.append(value)
    return fn(*positional, **named)


# ---- one call, bounded ----


class Stop(BaseException):
    """Raised in code that takes too long."""


def stop(ident):
    """Raise Stop in a thread, wherever it is. (Python 3.14 asks its hook about each call of a function in C.)"""
    itself('ctypes.call_function', lambda: ctypes.pythonapi.PyThreadState_SetAsyncExc(ctypes.c_ulong(ident), ctypes.py_object(Stop)))


watchdog = None


class Watchdog(threading.Thread):
    def __init__(self):
        super().__init__(daemon=True)
        self.turn, self.end, self.who = threading.Condition(), None, threading.main_thread().ident
        self.start()

    def run(self):
        with self.turn:
            while True:
                left = None if self.end is None else self.end - real_now()
                if left is not None and left <= 0:
                    self.end = None
                    stop(self.who)
                    continue
                self.turn.wait(left)

    def bound(self, seconds):
        with self.turn:
            self.end = None if seconds is None else real_now() + seconds
            self.turn.notify()


# ---- what a call leaves for later ----
#
# A timer, a thread or a task that a call does not wait for is part of what it does: the guest sees it through. A timer goes
# off as soon as nothing is left to do but wait for it, and the clock moves on to it.

LATER = {'timers': 20, 'seconds': 0.25}   # so many of one call, and so long for each and for all else; then it is said to go on
due = []        # the timers that wait for their time
fired = 0       # how many of this call went off
over = True     # has the call answered?
loops = []      # the event loops of this call
fails = []      # what failed in a task that nobody awaits


def waits():
    """Does the called code do nothing but wait for another thread?"""
    frame = top = sys._current_frames().get(threading.main_thread().ident)
    while frame:
        if frame.f_code is threading.Thread.start.__code__:
            return False   # (it only waits until the thread is there)
        frame = frame.f_back
    return over or top.f_code.co_filename == threading.__file__


def run_timer(self):
    global clock, fired, waited_for
    at, end = clock + self.interval, real_now() + self.interval
    mine = (at, len(due), self)
    due.append(mine)
    while not self.finished.wait(0.005):
        if real_now() >= end or fired < LATER['timers'] and waits() and mine is min(due, key=lambda d: d[:2]):
            break
    due.remove(mine)
    if not self.finished.is_set():
        waited_for += max(0.0, at - clock)
        clock, fired = max(clock, at), fired + 1
        self.function(*self.args, **self.kwargs)
    self.finished.set()


threading.Timer.run = run_timer


def at_rest(t):
    """A thread of a pool that has nothing to do: it waits there for as long as the program runs."""
    pool, frame = sys.modules.get('concurrent.futures.thread'), sys._current_frames().get(t.ident)
    return bool(pool and frame and frame.f_code is pool._worker.__code__ and t in pool._threads_queues and pool._threads_queues[t].empty())


def see_through(loop):
    """The tasks of a loop that nobody awaits, to their end; else what ended the wait."""
    import asyncio
    if not asyncio.all_tasks(loop):
        return None

    async def rest():
        while tasks := asyncio.all_tasks() - {asyncio.current_task()}:
            await asyncio.wait(tasks)
    loop.left, loop.ended = LATER['timers'], None
    loop.end = real_now() + LATER['seconds']
    try:
        bounded(lambda: loop.run_until_complete(rest()), 1)
    except (Stop, RuntimeError):
        return loop.ended or 'time'


def afterwards(before):
    """All that a call left is done: (was there something, what ended the wait when it still goes on)."""
    global over
    over, some, ended = True, bool(loops), None
    for loop in loops:
        ended = see_through(loop) or ended
    seen, end = fired, real_now() + LATER['seconds']
    while busy := [t for t in threading.enumerate() if t not in before and t is not watchdog and not at_rest(t)]:
        some = True
        if fired != seen:
            seen, end = fired, real_now() + LATER['seconds']
        if fired >= LATER['timers'] and due or real_now() > end:
            ended = 'timers' if fired >= LATER['timers'] and due else 'time'
            for t in busy:
                if plain_isinstance(t, threading.Timer):
                    t.cancel()
                else:
                    stop(t.ident)
            busy[0].join(0.05)
            break
        busy[0].join(0.005)
    return some, ended


def let_go():
    global fired, over
    for loop in loops:
        loop.close()
    if loops:
        gc.collect()   # (a task that failed says so when it goes)
    loops.clear()
    fails.clear()
    fired, over = 0, False


def bounded_from(seconds):
    """From now on the main thread has so long, then it gets a Stop. (None: as long as it takes.)"""
    global watchdog
    if watchdog is None or not watchdog.is_alive():
        watchdog = Watchdog()
    watchdog.bound(seconds)


def bounded(run, seconds):
    """What `run` gives; Stop when it takes longer."""
    bounded_from(seconds)
    try:
        return run()
    finally:
        watchdog.bound(None)


def waited(v):
    """An awaited answer, on the held clock: when nothing is left to do but wait, the clock moves on."""
    import asyncio   # (it takes longer to load than all the rest, and most code never waits)

    async def wait():
        return await v
    loop = asyncio.SelectorEventLoop()
    real = loop._selector.select

    def select(timeout=None):
        global clock, waited_for
        # (a real wait only while another thread may still have something to say)
        events = real(0 if timeout is not None and timeout <= 0 else 0.05 if threading.active_count() > 2 else 0)
        if not events and timeout is None:
            events = real(0.05)
        if not events and timeout:
            clock += timeout
            waited_for += timeout
            loop.left -= 1
        if loop.end and (loop.left < 0 or real_now() > loop.end):
            loop.ended = 'timers' if loop.left < 0 else 'time'
            loop.stop()
        return events
    loop._selector.select, loop.time, loop.left, loop.end = select, now, 0, None
    loop.set_exception_handler(lambda _, what: fails.append(error_of(what['exception'])) if 'exception' in what else None)
    asyncio.set_event_loop(loop)
    try:
        return loop.run_until_complete(wait())
    finally:
        loops.append(loop)
        asyncio.set_event_loop(None)


def settle(v):
    """An answer worked out to the end: awaited, or everything it yields."""
    if type(v) in (Probe, StandIn):
        return v
    if inspect.isasyncgen(v):
        async def all_of(it):
            return [x async for x in it]
        return Yielded(settle(all_of(v)))
    if inspect.isawaitable(v):
        return waited(v)
    if isinstance(v, types.GeneratorType) or isinstance(v, collections.abc.Iterator) and not isinstance(v, io.IOBase):
        out = Yielded()
        out.ended = False
        while len(out) < 300 and not out.ended:
            try:
                out.append(next(v))
            except StopIteration as e:
                out.ended, out.gave = True, e.value
        return out
    return v


class Yielded(list):
    """What an iterator gave; `ended`: all of it; `gave`: what it answered then."""
    ended, gave = True, None


Yielded.__name__ = 'iterator'


def files_in(folder):
    out, size = {}, 0
    for at, dirs, names in os.walk(folder):
        dirs.sort()
        for name in sorted(dirs) + sorted(names):
            full = os.path.join(at, name)
            key = os.path.relpath(full, folder).replace(os.sep, '/')
            if name in dirs:
                out[key + '/'] = 'folder'
                continue
            try:
                if not os.path.isfile(full):   # (a pipe has no end, and who reads it waits)
                    raise OSError
                size += os.path.getsize(full)
                if size > MOST['letters']:
                    out[key] = cut('files too large to be compared')
                    continue
                with open(full, 'rb') as f:
                    b = f.read()
                try:
                    text = None if b'\0' in b else b.decode('utf-8')
                except UnicodeDecodeError:
                    text = None
                out[key] = {'$': 'bytes', 'size': len(b), 'v': base64.b64encode(b).decode('ascii')} if text is None else text
            except OSError:
                out[key] = {'$': 'file', 'unread': True}
    return out


# ---- what a call leaves in the world: what the files of the project hold, and what the whole program shares ----

PLAIN = (type(None), bool, int, float, complex, str, bytes)
AS_MUCH = {'parts': 50_000, 'letters': 1_000_000}   # as much of one thing as is looked at after each call
ABOUT_IT = {'__name__', '__doc__', '__package__', '__loader__', '__spec__', '__file__', '__cached__', '__builtins__', '__path__', '__annotations__', '__module__', '__qualname__', '__dict__', '__weakref__', '__slots__'}   # (what Python itself says of a module or a class)
shared = dict(vars(builtins))
its_environment = dict(os.environ)
TOO_LARGE = {'$all': [cut('a value too large to be written down')]}
world = {}   # name -> (the thing, as it was written)


def held_by(modules):
    """[(name, value, is it a file's own affair)] of all that these modules hold, as far as they are the project's."""
    for module in modules:
        file = getattr(module, '__file__', None) if type(module) is types.ModuleType else None
        if type(file) is not str or not in_repo(file):
            continue
        at = os.path.relpath(os.path.realpath(file), root).replace(os.sep, '/')
        for name, v in list(vars(module).items()):
            if name in ABOUT_IT or isinstance(v, types.ModuleType):
                continue
            yield '%s: %s' % (at, name), v, is_private(name)
            if isinstance(v, type) and v.__module__ == module.__name__:
                for k, x in list(vars(v).items()):
                    if k not in ABOUT_IT and type(x) not in (types.GetSetDescriptorType, types.MemberDescriptorType):
                        yield '%s: %s.%s' % (at, name, k), x, is_private(name) or is_private(k)


def shared_now():
    """The same of what is not as it was in what the whole program shares."""
    for name, v in list(vars(builtins).items()):
        if name not in shared or v is not shared[name]:
            yield 'builtins.%s' % name, v, name == '_'
    for name in {*its_environment, *os.environ}:
        if os.environ.get(name) != its_environment.get(name):
            yield 'os.environ.%s' % name, os.environ.get(name), False


def as_held(name, v):
    """(the thing, as others see it written, what it keeps to itself). (Of what cannot be read, whether it is still the same one.)"""
    global MOST
    if type(v) in PLAIN or isinstance(v, type):
        return v, None, None
    if isinstance(v, types.FunctionType):
        return v, None, json.dumps(whole(closed_over(v)), sort_keys=True)
    most, MOST = MOST, AS_MUCH
    try:
        told = ser(v)
    finally:
        MOST = most
    if told == TOO_LARGE:
        lacking.append('what %s holds, which is too much to be looked at after each call' % name)
    aside = told.pop('aside', None) if isinstance(told, dict) else None
    return v, json.dumps(told, sort_keys=True), json.dumps(aside, sort_keys=True)


def still(had, now):
    v, text, _ = had
    return text == now[1] and (text is not None or v is now[0] or type(v) in PLAIN and type(v) is type(now[0]) and v == now[0])


def changed_world():
    """What is not as it was when this was last asked: ({ name: value }, the same of what a file keeps to itself)."""
    global world
    now, out = {}, ({}, {})
    for name, v, own in itertools.chain(held_by(list(sys.modules.values())), shared_now()):
        now[name] = as_held(name, v)
        if name not in world or not still(world[name], now[name]):
            out[own][name] = v
        elif world[name][2] != now[name][2]:   # (the same function, that holds something else now)
            out[1][name] = dict(closed_over(v)) if isinstance(v, types.FunctionType) else v
    for name in world:
        if name not in now:
            out[0][name] = None
    world = now
    return out


# What a file holds when it is loaded is no doing of the one that asked for it. (Of the file that is called, it is what is compared.)
called = os.path.normcase(os.path.realpath(os.path.join(root, job.get('file') or '')))
exec_module = importlib.machinery.SourceFileLoader.exec_module


def loads(self, module):
    before = len(left_out)
    try:
        exec_module(self, module)
    except Exception:
        if in_repo(self.path) or not stands_in(module, before):
            raise
        return
    if module.__name__ == 'asyncio.windows_events':
        asked_first(module.IocpProactor, 'connect', lambda args: args[1])
        asked_first(module.IocpProactor, 'sendto', lambda args: args[3] if len(args) > 3 else None)
    if os.path.normcase(os.path.realpath(self.path)) != called:
        world.update((name, as_held(name, v)) for name, v, _ in held_by([module]))


importlib.machinery.SourceFileLoader.exec_module = loads


def short(v):
    """A value to be told of once: something long by how it begins and a mark of the whole."""
    told = ser(v)
    text = json.dumps(told, sort_keys=True)
    return told if len(text) <= 10_000 else {'$': 'more', 'v': text[:200], 'n': len(text) - 200, 'mark': hashlib.sha1(text.encode()).hexdigest()}


def beside():
    """Marks of what is not for others to see, and of what only a library that is not there could tell."""
    opened, kept = changed_world()
    given = at_load + handed_over
    aside = {**({'kept': whole(kept)} if kept else {}), **({'handed': hashlib.sha1('\n'.join(given).encode()).hexdigest()} if given else {}), **({'waited': '%.6f' % waited_for} if waited_for else {})}
    return {'world': {k: ser(v) for k, v in opened.items()}, 'beside': {'$all': [''], 'aside': aside}}


def read(value):
    """An answer written down: what that takes is not the code's time."""
    try:
        return bounded(lambda: ser(value), 30)
    except Stop:
        return {'$all': [cut('a value that takes too long to be read')]}


quiet = 0   # how many calls gave nothing back and did nothing that is seen


def once(run, args, ms, effects=True, self=None):
    """One call: its answer, what it printed, and what it did (with `self`, the object whose method it is)."""
    global quiet
    asked.clear()
    dialled.clear()
    printed.take()
    same_again()
    if outward:
        outward.on = True
    row, before, answer = {}, set(threading.enumerate()), None
    try:
        answer = bounded(lambda: settle(run()), ms / 1000)
        row = {'ok': True, 'value': read(answer)}
    except Stop:
        row = {'timeout': True}
    except BaseException as e:
        row = {'ok': False, 'error': error_of(e)}
    if effects and not row.get('timeout'):
        some, goes_on = afterwards(before)
        row['effects'] = {'args': [ser(None if a is ABSENT else a) for a in args]}
        if goes_on:
            row['effects']['goesOn'] = goes_on
        if some and row['ok'] and repr(now := read(answer)) != repr(row['value']):
            row['effects']['after'] = now
        if fails:
            row['effects']['fails'] = list(fails)
        files = files_in(work)
        lacking.extend('what was to be sent to %s' % ':'.join(str(x) for x in at) for at in dialled)
        if asked:
            row['effects']['calls'] = list(asked)
        if files:
            row['effects']['files'] = files
        nothing = row['ok'] and answer is None and len(row['effects']) == 1 and not handed_over and not waited_for and not printed.tell()
        # (Of a method that gives nothing back, its object is where it shows what it did.)
        if row['ok'] and answer is None and self is not None:
            row['effects']['self'] = ser(self)
        told = beside()
        row['effects'].update(told)
        quiet += nothing and not told['world'] and 'kept' not in told['beside']['aside']
    if outward:
        noted, outward.on = outward.taken(), False
        if not outward.lost:
            row['outward'] = noted
    return {**row, **printed.take()}


# ---- watching: what a function reads of its arguments ----
#
# Each argument is a probe that notes what is asked of it. Where the code decides (is it true, is it more than 10, is it
# a dict, is it there at all), the probe answers as it is told, and notes the condition the way was taken under.

number = (int, float, complex)
TYPES = {'string': str, 'array': list, 'object': dict}
METHODS = {kind: {n for n in dir(t) if not n.startswith('_')} for kind, t in TYPES.items()}
plain_isinstance = isinstance


class Watch:
    def __init__(self, turns):
        self.root, self.turns, self.trace, self.reads = {}, turns, [], 0

    def choose(self, options):
        """Which of so many ways to answer: as this run was told, the first one after that."""
        i = len(self.trace)
        pick = self.turns[i] if i < len(self.turns) else 0
        self.trace.append((pick, options))
        return pick

    def read(self):
        self.reads += 1
        if self.reads > 4000:
            raise Exception('shape: too many reads')


def mark(n, kind, value=1):
    n.setdefault('t', {})[kind] = value


def below(n, key):
    return n.setdefault('k', {}).setdefault(str(key), {})


def simple(v):
    return v is None or type(v) in (str, int, bool) or type(v) is float and v == v and abs(v) != float('inf')


SAYS = {'==': operator.eq, '<': operator.lt, '<=': operator.le, '>': operator.gt, '>=': operator.ge, 'truth': lambda lit, _: bool(lit)}


def decide(p, op, value=None):
    """A yes or no about a probe, and the condition it stands for."""
    n, w = p.__n__, p.__w__
    # What was answered once stays the answer, and what follows from it.
    for had, lit, yes in n.get('c', ()):
        if had == op and lit == value and type(lit) is type(value):
            return yes
        if had == '==' and yes and op in SAYS:
            try:
                return SAYS[op](lit, value)
            except TypeError:
                return False
        if had == 'len' and op == 'truth':
            return lit > 0
    yes = w.choose(2) == 0
    n.setdefault('c', []).append([op, value, yes])
    return yes


def compared(op):
    def compare(self, other):
        w, n = self.__w__, self.__n__
        w.read()
        if type(other) is Probe:
            return w.choose(2) == 0 if other is not self else op in ('==', '<=', '>=')
        if plain_isinstance(other, enum.Enum):
            other = other.value
        if not simple(other):
            return op == '!='
        if op in ('==', '!='):
            if type(other) is str:
                mark(n, 'string')
            elif plain_isinstance(other, number) and type(other) is not bool:
                mark(n, 'number')
            return decide(self, '==', other) == (op == '==')
        mark(n, 'string' if type(other) is str else 'number')
        return decide(self, op, other)
    return compare


def counted(name):
    """Arithmetic: done with a one, or with the text x beside a text."""
    def count(self, *others):
        self.__w__.read()
        other = others[0] if others else None
        if type(other) is str or 'string' in self.__n__.get('t', {}) and name in ('__add__', '__mod__', '__mul__'):
            mark(self.__n__, 'string')
            me = 'x'
        elif plain_isinstance(other, (list, tuple)) and name in ('__add__', '__radd__'):
            mark(self.__n__, 'array')
            me = type(other)([probe(self.__n__.setdefault('e', {}), self.__w__)])
        elif others and not plain_isinstance(other, number) and type(other) is not Probe:
            return probe({}, self.__w__)
        else:
            mark(self.__n__, 'number')
            me = 1
        got = getattr(me, name)(*[1 if type(o) is Probe else o for o in others])
        if got is NotImplemented:
            got = getattr(float(me), name)(*[float(1 if type(o) is Probe else o) for o in others]) if me == 1 else got
        return got
    return count


def unpacks(frame):
    """Into how many names the line that iterates takes a value apart, or None."""
    code, at = frame.f_code.co_code, frame.f_lasti
    while at >= 0 and opcode.opname[code[at]] == 'CACHE':
        at -= 2
    return code[at + 1] if at >= 0 and opcode.opname[code[at]] == 'UNPACK_SEQUENCE' else None


class Probe:
    __slots__ = ('__n__', '__w__')

    def __getattribute__(self, name):
        if name in ('__n__', '__w__'):
            return object.__getattribute__(self, name)
        n, w = self.__n__, self.__w__
        w.read()
        if name == '__class__':
            return Probe
        if name.startswith('__') and name.endswith('__'):
            return object.__getattribute__(self, name)
        known = n.get('t', {})
        kinds = [k for k in METHODS if name in METHODS[k]]
        settled = [k for k in kinds if k in known]
        kind = settled[0] if settled else kinds[0] if len(kinds) == 1 and not ('fields' in known) else None
        if kind is None and kinds and 'fields' not in known:
            return lambda *a, **k: builtin(self, name, kinds, a, k)
        if kind:
            return lambda *a, **k: builtin(self, name, [kind], a, k)
        mark(n, 'fields')
        return child(below(n, name), w)

    def __setattr__(self, name, value):
        self.__w__.read()
        mark(self.__n__, 'fields')

    def __delattr__(self, name):
        mark(self.__n__, 'fields')

    def __getitem__(self, key):
        n, w = self.__n__, self.__w__
        w.read()
        if plain_isinstance(key, slice):
            mark(n, 'length')
            return self
        if type(key) is int:
            mark(n, 'array')
            return probe(n.setdefault('e', {}), w)
        mark(n, 'object')
        return child(below(n, key), w) if type(key) is str else probe(n.setdefault('any', {}), w)

    def __setitem__(self, key, value):
        self.__w__.read()
        mark(self.__n__, 'array' if type(key) is int else 'object')

    def __delitem__(self, key):
        mark(self.__n__, 'array' if type(key) is int else 'object')
        if type(key) is str:
            below(self.__n__, key)

    def __contains__(self, key):
        self.__w__.read()
        if not simple(key):
            return self.__w__.choose(2) == 0
        yes = decide(self, 'has', key)
        if yes and type(key) is str and not {'string', 'array'} & self.__n__.get('t', {}).keys():
            below(self.__n__, key)
        return yes

    def __iter__(self):
        n, w = self.__n__, self.__w__
        w.read()
        many = unpacks(sys._getframe(1))
        if many:
            mark(n, 'tuple', max(many, n.get('t', {}).get('tuple', 0)))
            return iter([child(below(n, i), w) for i in range(many)])
        mark(n, 'array')
        return iter([probe(n.setdefault('e', {}), w) for _ in range(length(self))])

    def __len__(self):
        self.__w__.read()
        mark(self.__n__, 'length')
        return length(self)

    def __bool__(self):
        self.__w__.read()
        return decide(self, 'truth')

    def __call__(self, *args, **kw):
        n, w = self.__n__, self.__w__
        w.read()
        mark(n, 'function')
        # What it is handed is called back, so that what that code reads shows too.
        for f in list(args) + list(kw.values()):
            if type(f) in (types.FunctionType, types.MethodType):
                try:
                    settle(f(*[probe({}, w) for p in params_of(f) if p.default is p.empty and p.kind in (p.POSITIONAL_ONLY, p.POSITIONAL_OR_KEYWORD)]))
                except Exception:
                    pass
        return child(n.setdefault('r', {}), w)

    def __enter__(self):
        mark(self.__n__, 'fields')
        inner = below(self.__n__, '__enter__')
        mark(inner, 'function')
        return probe(inner.setdefault('r', {}), self.__w__)

    def __exit__(self, *exc):
        return False

    def __await__(self):
        mark(self.__n__, 'awaited')
        return self
        yield

    async def __aenter__(self):
        inner = below(self.__n__, '__enter__')
        got = self.__enter__()
        mark(inner['r'], 'awaited')
        return got

    async def __aexit__(self, *exc):
        return False

    def __aiter__(self):
        mark(self.__n__, 'array')

        async def each():
            yield probe(self.__n__.setdefault('e', {}), self.__w__)
        return each()

    def __next__(self):
        return probe(self.__n__.setdefault('e', {}), self.__w__)

    def __str__(self):
        self.__w__.read()
        mark(self.__n__, 'string')
        return 'x'

    __repr__ = __str__

    def __format__(self, form):
        if form and form[-1] in 'bcdeEfFgGnoxX%':
            mark(self.__n__, 'number')
            return format(1, form)
        return format(str(self), form)

    def __bytes__(self):
        return b'x'

    def __fspath__(self):
        mark(self.__n__, 'string')
        return 'x'

    def __int__(self):
        mark(self.__n__, 'number')
        return 1

    __index__ = __int__

    def __float__(self):
        mark(self.__n__, 'number')
        return 1.0

    def __hash__(self):
        return 1

    __eq__, __ne__, __lt__, __le__, __gt__, __ge__ = (compared(op) for op in ('==', '!=', '<', '<=', '>', '>='))


for name in ('add', 'sub', 'mul', 'truediv', 'floordiv', 'mod', 'pow', 'divmod', 'lshift', 'rshift', 'and', 'or', 'xor'):
    for side in ('', 'r'):
        setattr(Probe, '__%s%s__' % (side, name), counted('__%s%s__' % (side, name)))
for name in ('neg', 'pos', 'abs', 'invert', 'round', 'trunc', 'floor', 'ceil'):
    setattr(Probe, '__%s__' % name, counted('__%s__' % name))


def probe(n, w):
    p = object.__new__(Probe)
    object.__setattr__(p, '__n__', n)
    object.__setattr__(p, '__w__', w)
    return p


def child(n, w):
    """Something read of a probe: a probe, and in another run nothing."""
    for op, _, yes in n.get('c', ()):
        if op == 'none':
            return None if yes else probe(n, w)
    none = w.choose(2) == 1
    n.setdefault('c', []).append(['none', None, none])
    return None if none else probe(n, w)


def length(p):
    for op, value, yes in p.__n__.get('c', ()):
        if op == 'len':
            return value
        if op == 'truth' and not yes:
            return 0
    many = [1, 0, 2][p.__w__.choose(3)]
    p.__n__.setdefault('c', []).append(['len', many, True])
    return many


def builtin(p, name, kinds, args, kw):
    """A method that texts, lists or dicts have, called on a probe."""
    n, w = p.__n__, p.__w__
    if name in ('get', 'pop', 'setdefault') and args and type(args[0]) is str and 'object' in kinds:
        mark(n, 'object')
        got = child(below(n, args[0]), w)
        return args[1] if got is None and len(args) > 1 else got
    if len(kinds) > 1:
        # (append and update say what it is; copy, count, index, clear and pop do not)
        kinds = ['array'] if 'array' in kinds else kinds
    kind = kinds[0]
    mark(n, kind)
    if kind == 'string':
        if name in ('startswith', 'endswith') and args and type(args[0]) is str:
            return decide(p, 'starts' if name == 'startswith' else 'ends', args[0])
        return getattr('x', name)(*['x' if type(a) is Probe else a for a in args], **kw)
    if kind == 'object':
        if name in ('items', 'keys', 'values', 'copy'):
            inner = n.setdefault('any', {})
            pairs = {} if length(p) == 0 else {k: probe(v, w) for k, v in n.get('k', {}).items()} or {'x': probe(inner, w)}
            return getattr(pairs, name)()
        return probe({}, w) if name in ('get', 'pop', 'setdefault', 'popitem') else None
    if name in ('pop',):
        return probe(n.setdefault('e', {}), w)
    if name == 'copy':
        return p
    if name in ('index', 'count'):
        return 0
    return None


def watched_isinstance(v, cls):
    if type(v) is not Probe:
        return plain_isinstance(v, cls)
    n = v.__n__
    v.__w__.read()
    classes = [c for c in flat(cls) if plain_isinstance(c, type)]
    was = n.get('t', {}).get('is')
    if was:
        try:
            return issubclass(class_named(was), tuple(classes))
        except Exception:
            return False
    for c in classes:
        if c is object:
            return True
        kind = 'string' if c is str else 'boolean' if c is bool else 'number' if issubclass(c, number) else 'object' if c in (dict, collections.abc.Mapping, collections.abc.MutableMapping) else 'array' if c in (list, collections.abc.Sequence, collections.abc.Iterable) else 'function' if c is collections.abc.Callable else None
        known = {'string', 'number', 'boolean', 'object', 'array', 'function', 'fields'} & n.get('t', {}).keys()
        if kind and known:
            if kind in known:
                return True
            continue
        if known and known != {'fields'}:
            continue
        if decide(v, 'is', name_of(c)):
            mark(n, kind or 'is', 1 if kind else name_of(c))
            return True
    return False


def flat(cls):
    return [x for c in cls for x in flat(c)] if plain_isinstance(cls, tuple) else list(typing.get_args(cls)) if hasattr(cls, '__args__') else [cls]


def name_of(cls):
    return '%s:%s' % (cls.__module__, cls.__qualname__)


def typed(n, t, depth=0):
    """What an annotation says about an argument, as if it had been read."""
    if t is None or t is inspect.Parameter.empty or t is typing.Any or depth > 4:
        return
    origin, args = typing.get_origin(t), typing.get_args(t)
    if origin is typing.Union or type(t).__name__ == 'UnionType':
        rest = [a for a in args if a is not type(None)]
        typed(n, rest[0] if rest else None, depth)
        if len(rest) < len(args):
            n.get('t', {}).pop('sure', None)
        return
    elif type(t).__name__ == '_LiteralGenericAlias' or origin is getattr(typing, 'Literal', 0):
        n['v'] = [a for a in args if simple(a)]
    elif origin is collections.abc.Callable:
        mark(n, 'function')
        if args:
            typed(n.setdefault('r', {}), args[-1], depth + 1)
    elif origin is tuple and args and args[-1] is not Ellipsis:
        mark(n, 'tuple', len(args))
        for i, a in enumerate(args):
            typed(below(n, i), a, depth + 1)
    elif origin in (list, tuple, set, frozenset) or plain_isinstance(origin, type) and issubclass(origin, collections.abc.Iterable) and not issubclass(origin, collections.abc.Mapping):
        mark(n, 'array')
        if args:
            typed(n.setdefault('e', {}), args[0], depth + 1)
    elif plain_isinstance(origin, type) and issubclass(origin, collections.abc.Mapping):
        mark(n, 'object')
    elif plain_isinstance(t, type):
        if t is str:
            mark(n, 'string')
        elif t is bool:
            mark(n, 'boolean')
        elif t in (int, float):
            mark(n, 'number')
        elif t in (list, dict):
            mark(n, 'array' if t is list else 'object')
        elif t is bytes:
            mark(n, 'bytes')
        elif t is not object and not getattr(t, '_is_protocol', False) and not inspect.isabstract(t):
            mark(n, 'is', name_of(t))
            hints = {}
            try:
                hints = typing.get_type_hints(t if dataclasses.is_dataclass(t) else t.__init__)
            except Exception:
                pass
            for p in params_of(t):
                if p.default is p.empty and p.kind in (p.POSITIONAL_OR_KEYWORD, p.KEYWORD_ONLY):
                    below(n, p.name).setdefault('t', {'any': 1})
                    typed(below(n, p.name), hints.get(p.name), depth + 1)
    elif hasattr(t, '__bound__'):
        typed(n, t.__bound__, depth + 1)
    if set(n.get('t', {})) - {'optional', 'any'}:
        mark(n, 'sure')   # nobody who follows the annotation gives nothing


declared = {}  # (function, is it bound): what is written about each of its parameters


def declared_of(fn):
    """For each parameter: its shape as its annotation or its default says it, and whether it need not be given; None for * and **."""
    key = getattr(fn, '__func__', fn), hasattr(fn, '__func__')
    if key not in declared:
        try:
            hints = typing.get_type_hints(fn.__init__ if plain_isinstance(fn, type) else fn)
        except Exception:
            hints = {}
        out = declared[key] = []
        for p in params_of(fn):
            free = p.default is not p.empty
            n = {'t': {'optional' if free else 'any': 1}}
            typed(n, hints.get(p.name))
            if free and set(n['t']) == {'optional'} and simple(p.default) and p.default is not None:
                typed(n, type(p.default))
            out.append(None if p.kind in (p.VAR_POSITIONAL, p.VAR_KEYWORD) else (json.dumps(n), free))
    return declared[key]


def probes_for(fn, w, prefix=''):
    """One probe per parameter; one that need not be given is left out in another run."""
    out = []
    for i, said in enumerate(declared_of(fn)):
        if said is None:
            out.append(ABSENT)
            continue
        n = w.root.setdefault('k', {})['%s%d' % (prefix, i)] = json.loads(said[0])
        absent = said[1] and w.choose(2) == 1
        if said[1]:
            n.setdefault('c', []).append(['absent', None, absent])
        out.append(ABSENT if absent else probe(n, w) if said[1] or 'sure' in n['t'] else child(n, w))
    return out


def watch(run, turns):
    """One way through the code: the shape, and where it decided; how to answer there is said (ways.js)."""
    global watching
    w = Watch(turns)
    watching, builtins.isinstance, before = True, watched_isinstance, set(threading.enumerate())
    try:
        bounded(lambda: run(w), 1.5)
    except (Exception, Stop, SystemExit):
        pass   # (what it read so far counts)
    try:
        afterwards(before)   # (what it reads later counts too)
    finally:
        let_go()
        watching, builtins.isinstance = False, plain_isinstance
    return {'shape': w.root, 'trace': w.trace}


# ---- the project's own tests: how they call a function, with the objects they make for it ----


class Reached(BaseException):
    """A test has come to the call that was asked for."""

    def __init__(self, real, args, kw):
        self.real, self.given = real, (args, kw)


tapped = set()  # (which module or class, name)
came = {}       # what a function is called in its file: how often a test has come to it
awaited = None  # what a function is called, and whether to end the test at a call: asked with how many came before, and its arguments


def tap(holder, name):
    """Put a function in place of one of the project's that stops the test at the call that is asked for."""
    if plain_isinstance(holder, type):
        holder = next((c for c in holder.__mro__ if name in c.__dict__), holder)
    key = getattr(holder, '__qualname__', '') + '.' + name
    if (id(holder), name) in tapped:
        return key
    raw = inspect.getattr_static(holder, name)
    real = raw.__func__ if plain_isinstance(raw, (staticmethod, classmethod)) else raw.fget if plain_isinstance(raw, property) else raw

    @functools.wraps(real)
    def stop(*args, **kw):
        global awaited
        came[key] = came.get(key, 0) + 1
        if awaited is not None and awaited[0] == key and awaited[1](came[key] - 1, args, kw):
            awaited = None
            raise Reached(real, args, kw)
        return real(*args, **kw)
    put = type(raw)(stop) if plain_isinstance(raw, (staticmethod, classmethod)) else property(stop, raw.fset, raw.fdel) if plain_isinstance(raw, property) else stop
    setattr(holder, name, put)
    if plain_isinstance(holder, types.ModuleType):
        for module in list(sys.modules.values()):
            if in_repo(getattr(module, '__file__', None)):
                for k, v in list(vars(module).items()):
                    if v is raw:
                        setattr(module, k, put)
    tapped.add((id(holder), name))
    return key


class Marked:
    """pytest.mark: what a test is marked with is kept on it."""

    def __init__(self, name=None, args=(), kw=None):
        self.name, self.args, self.kw = name, args, kw or {}

    def __getattr__(self, name):
        if name.startswith('__'):
            raise AttributeError(name)
        return Marked(name)

    def __call__(self, *args, **kw):
        if len(args) == 1 and not kw and (plain_isinstance(args[0], type) or inspect.isfunction(args[0])):
            try:
                args[0].__marks__ = [*args[0].__dict__.get('__marks__', []), self]
            except (AttributeError, TypeError):
                pass
            return args[0]
        return Marked(self.name, args, kw)


class Expected:
    """pytest.raises and its like: what happens inside is the test's own business."""
    value = None

    def __enter__(self):
        return self

    def __exit__(self, kind, value, trace):
        self.value = value
        return kind is not None and issubclass(kind, Exception)

    def match(self, *a):
        return True


class Patches:
    """monkeypatch, as far as setting things goes."""

    def setattr(self, target, name, value=None, raising=True):
        if type(target) is str:
            target, _, attr = target.rpartition('.')
            target, name, value = importlib.import_module(target), attr, name
        setattr(target, name, value)

    def delattr(self, target, name, raising=True):
        if hasattr(target, name):
            delattr(target, name)

    def setitem(self, target, key, value):
        target[key] = value

    def delitem(self, target, key, raising=True):
        target.pop(key, None)

    def setenv(self, name, value, prepend=None):
        os.environ[name] = str(value)

    def delenv(self, name, raising=True):
        os.environ.pop(name, None)

    def chdir(self, path):
        os.chdir(path)

    def syspath_prepend(self, path):
        sys.path.insert(0, str(path))

    def context(self):
        return contextlib.nullcontext(self)


def fixture(fn=None, **kw):
    if fn is None:
        return lambda f: fixture(f, **kw)
    fn.__fixture__ = kw
    return fn


def test_tools():
    """Enough of pytest to make what a test makes: marks, fixtures, parameters. The project's own tests load with it."""
    m = StandInModule('pytest')
    skip = lambda *a, **k: (_ for _ in ()).throw(importlib.import_module('unittest').SkipTest())
    vars(m).update(mark=Marked(), fixture=fixture, raises=lambda *a, **k: Expected() if len(a) < 2 else None, warns=lambda *a, **k: Expected(), deprecated_call=lambda *a, **k: Expected(),
                   param=lambda *v, **k: Param(v), approx=lambda x, **k: x, skip=skip, fail=skip, xfail=skip, importorskip=lambda name, *a, **k: importlib.import_module(name), MonkeyPatch=Patches, __path__=[], __version__='9')
    return m


class Param(tuple):
    pass


def built(name, module, inst, made, depth=0):
    """The value of a fixture: one of the class, of the module, of a conftest.py above it, or pytest's own."""
    if name in made:
        return made[name]
    own = {'monkeypatch': Patches, 'tmp_path': lambda: pathlib.Path(work), 'tmpdir': lambda: pathlib.Path(work), 'request': lambda: Object({'param': None, 'node': Object({'name': 'test'})}), 'capsys': lambda: Object({'readouterr': lambda: Object({'out': '', 'err': ''})}), 'caplog': lambda: StandIn('caplog'), 'recwarn': lambda: []}
    fn = getattr(type(inst), name, None) if inst is not None else None
    bound = fn is not None and hasattr(fn, '__fixture__')
    if not bound:
        fn = next((vars(m)[name] for m in (module, *conftests(module)) if name in vars(m)), None)
        fn = fn or next((v for m in (module, *conftests(module)) for v in vars(m).values() if getattr(v, '__fixture__', {}).get('name') == name), None)
    if fn is None or not hasattr(fn, '__fixture__') or depth > 8:
        if name in own:
            return own[name]()
        raise LookupError(name)
    choices = fn.__fixture__.get('params')
    made_too = dict(made, request=Object({'param': choices[0], 'node': Object({'name': 'test'})})) if choices else made
    value = fn(*([inst] if bound else []), **{p.name: built(p.name, module, inst, made_too, depth + 1) for p in params_of(fn)[1 if bound else 0:] if p.default is p.empty})
    made[name] = next(value) if inspect.isgenerator(value) else settle(value)
    return made[name]


@functools.lru_cache(None)
def conftests(module):
    out, folder = [], os.path.dirname(os.path.realpath(module.__file__))
    while folder.startswith(root):
        if os.path.exists(os.path.join(folder, 'conftest.py')):
            try:
                out.append(load(os.path.relpath(os.path.join(folder, 'conftest.py'), root).replace(os.sep, '/')))
            except Exception:
                pass
        if folder == root:
            break
        folder = os.path.dirname(folder)
    return out


def cases_of(fn):
    """The parameters a test is given, one set after the other."""
    sets = [{}]
    for mark in reversed(fn.__dict__.get('__marks__', [])):
        if mark.name != 'parametrize' or len(mark.args) < 2:
            continue
        names = [n.strip() for n in mark.args[0].split(',')] if type(mark.args[0]) is str else list(mark.args[0])
        rows = [v if len(names) > 1 or plain_isinstance(v, Param) else (v,) for v in mark.args[1]]
        sets = [dict(s, **dict(zip(names, row))) for row in rows for s in sets][:40]
    return sets


@functools.lru_cache(None)
def written(path, name):
    """A test as it is written, and the plain values in it."""
    with open(os.path.join(root, *path.split('/')), 'rb') as f:
        node = ast.parse(f.read())
    for part in name.split('.'):
        node = next(n for n in ast.walk(node) if isinstance(n, (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef)) and n.name == part)
    said = ast.get_docstring(node, clean=False)
    return node, [n for n in ast.walk(node) if isinstance(n, ast.Constant) and type(n.value) in (str, int, float, bool) and n.value != said]


def turned(module, spec):
    """The test with one of its values another one: { turn: [which, value] }."""
    node, values = written(spec['path'], spec['name'])
    which, value = spec['turn']
    was, values[which].value = values[which].value, value
    try:
        space = dict(vars(module))
        exec(compile(ast.fix_missing_locations(ast.Module(body=[node], type_ignores=[])), module.__file__, 'exec'), space)
        return space[node.name]
    finally:
        values[which].value = was


def run_test(module, name, other=None):
    """Run one test, every one of its cases, as its framework would; Reached ends it."""
    *outer, last = name.split('.')
    cls = None
    for part in outer:
        cls = getattr(cls or module, part)
    fn = other or getattr(cls or module, last)
    for case in cases_of(fn):
        inst, made = None, dict(case)
        if cls is not None:
            inst = cls(last) if any(c.__name__ == 'TestCase' for c in cls.__mro__) else cls()
            for before in ('setUpClass', 'setup_class', 'setUp', 'setup', 'setup_method'):
                if hasattr(inst, before):
                    f = getattr(inst, before)
                    f(*[None for p in params_of(f) if p.default is p.empty and p.kind is p.POSITIONAL_OR_KEYWORD])
        used = [n for mark in (cls.__dict__.get('__marks__', []) if cls else []) + fn.__dict__.get('__marks__', []) if mark.name == 'usefixtures' for n in mark.args]
        around = [k for m in (module, *conftests(module), *([cls] if cls else [])) for k, v in list(vars(m).items()) if getattr(v, '__fixture__', {}).get('autouse')]
        for k in [*around, *used]:
            built(k, module, inst, made)
        named = {p.name: built(p.name, module, inst, made) for p in params_of(fn)[1 if cls else 0:] if p.default is p.empty and p.kind in (p.POSITIONAL_OR_KEYWORD, p.KEYWORD_ONLY)}
        try:
            settle(fn(*([inst] if inst is not None else []), **named))
        except Exception:
            pass   # (how the test ends is not asked; the next case may come to the call)


@functools.lru_cache(None)
def tests_of(file):
    """A file of tests, loaded once with the conftest.py above it; None when it cannot be loaded here."""
    if not plain_isinstance(sys.modules.get('pytest'), StandInModule):
        sys.modules['pytest'] = test_tools()
    try:
        tests = load(file)
        conftests(tests)
        return tests
    except (Exception, SystemExit):
        return None


@functools.lru_cache(None)
def plain_path(file):
    return os.path.normcase(os.path.realpath(file)) if file else ''


def tap_at(op):
    """Tap what a question is about, in every module its file was loaded as (tests may import it by another name): its key."""
    key, file = None, plain_path(os.path.join(root, *job['file'].split('/')))
    for module in [m for m in list(sys.modules.values()) if plain_path(getattr(m, '__file__', None)) == file]:
        try:
            fn = at_path(op['path'], module)
            key = tap(fn, op.get('method') or '__init__') if plain_isinstance(fn, type) else tap(at_path(op['path'][:-1], module), op['path'][-1])
        except (AttributeError, KeyError, StopIteration, TypeError):
            pass
    return key


def apart(run, seconds):
    """Do something in a copy of the process, where the system can do that: what a test changes stays with it."""
    child = itself('os.fork', os.fork) if hasattr(os, 'fork') else None
    if child == 0:
        faulthandler.dump_traceback_later(seconds, exit=True, file=trouble if 'WRKR_DEBUG' in os.environ else nowhere)
    if not child:
        try:
            run()
        except Exception:
            pass   # (a test that cannot be run here says nothing)
    if child == 0:
        os._exit(0)
    if child:
        os.waitpid(child, 0)


def visits(n, op):
    """How often each of some tests comes to each of some functions."""
    for test in op['inputs']:
        tests_of(test['path'])
    keys = [tap_at(at) for at in op['visits']]

    def one(i, test):
        came.clear()
        same_again()
        try:
            bounded(lambda: run_test(tests_of(test['path']), test['name']), 2)
        except (Exception, Stop, SystemExit):
            pass   # (what it came to so far counts)
        write({'call': n, 'input': i, 'came': [came.get(k, 0) for k in keys]})
    for i, test in enumerate(op['inputs']):
        if tests_of(test['path']):
            apart(lambda: one(i, test), 4)


def from_test(op, spec):
    """The call a test makes: (what to call, what it is given), or None when the test does not come to it."""
    global awaited
    tests = tests_of(spec['path'])
    key = tap_at(op)
    seen = []   # what the calls of the test as it is written are given

    def look(n, args, kw):
        if n < 20:
            seen.append(ser([args, kw]))

    def run(test, end):
        global awaited
        came.clear()
        same_again()
        awaited = key, end
        bounded(lambda: run_test(tests, spec['name'], test), 2)
    try:
        if 'turn' in spec:
            # The first call that is given something else than it is by the test as it is written.
            run(None, look)
            run(turned(tests, spec), lambda n, args, kw: n < 20 and (n >= len(seen) or ser([args, kw]) != seen[n]))
        else:
            run(None, lambda n, args, kw: n == spec['call'])
        return None
    except Reached as r:
        real, args, kw = r.real, list(r.given[0]), dict(r.given[1])
    except (Exception, Stop, SystemExit):
        return None
    finally:
        awaited = None
        os.chdir(work)
    if real.__name__ == '__init__':
        return (lambda: type(args[0])(*args[1:], **kw)), args[1:], kw
    return (lambda: real(*args, **kw)), args, kw


# ---- the project's own tests, as pytest runs them: what goes into a changed function, and what comes out ----


class Suite:
    """
    One run of the tests, in a copy of the project. Where a test comes into a function of `job['noted']`, it is noted what that was given, and what
    came of it. Nothing in the code is changed: Python itself says when a function begins and ends (sys.monitoring).
    """
    NUMBER = 4   # (one of those Python has for tools: the marks have the one before it, and coverage and debuggers their own)

    def __init__(self):
        self.names = {os.path.normcase(os.path.realpath(os.path.join(root, *p.split('/')))): (p, set(names)) for p, names in job['noted'].items()}
        self.codes, self.open, self.active, self.mine = {}, {}, {}, threading.local()
        self.test, self.times, self.spent, self.cost, self.told = None, {}, {}, 0.0, False
        self.begun, self.seconds, self.came = real_now(), 0.0, 0.0

    def watch(self):
        says, real = sys.monitoring, importlib.machinery.SourceFileLoader.get_code
        own, self.every = says.events.PY_START | says.events.PY_RETURN | says.events.PY_YIELD | says.events.PY_RESUME, says.events.PY_UNWIND

        def look(code, path, names):
            # (Of a function that is asked for, those that are written in it too: they run when it is long over.)
            within = code.co_qualname.split('.<locals>.')
            name = '.'.join(within)
            if '<' not in name and any('.'.join(within[:i + 1]) in names for i in range(len(within))):
                self.codes[code] = path, name
                says.set_local_events(self.NUMBER, code, own)
            for x in code.co_consts:
                if isinstance(x, types.CodeType):
                    look(x, path, names)

        def get_code(loader, name):
            code, here = real(loader, name), self.names.get(os.path.normcase(os.path.realpath(loader.get_filename(name))))
            if code and here:
                look(code, *here)
            return code
        importlib.machinery.SourceFileLoader.get_code = get_code
        says.use_tool_id(self.NUMBER, 'wrkr tests')
        for event, do in ((says.events.PY_START, self.begins), (says.events.PY_RETURN, self.returns), (says.events.PY_YIELD, self.yields), (says.events.PY_RESUME, self.resumes), (says.events.PY_UNWIND, self.fails)):
            says.register_callback(self.NUMBER, event, self.once_each(do))
        says.set_events(self.NUMBER, self.every)

    def once_each(self, do):
        """(What reading a value runs of the project's code is no call of a test. How long it takes is not the tests' time.)"""
        def told(code, offset, value=None):
            if self.test is None or getattr(self.mine, 'busy', False) or not self.open and do != self.begins:
                return
            self.mine.busy, since = True, real_now()
            try:
                do(code, sys._getframe(1), value)
            finally:
                self.mine.busy = False
                self.cost += real_now() - since
        return told

    def left(self):
        return self.seconds - (real_now() - self.begun)

    def begins(self, code, frame, _):
        key = self.codes[code]
        n = self.times[key] = self.times.get(key, 0) + 1
        # (The first call of each is always noted. All of its others get no more than half of the time that is left for notes, and those half of the tests' time.)
        if n > 1 and self.spent.get(key, 0.0) > (self.seconds / 2 - self.cost) / 2:
            return
        since, flags = real_now(), code.co_flags
        names = code.co_varnames[:code.co_argcount + code.co_kwonlyargcount + bool(flags & inspect.CO_VARARGS) + bool(flags & inspect.CO_VARKEYWORDS)]
        given = {x: frame.f_locals[x] for x in names if x in frame.f_locals}
        call = {'key': key, 'objects': list(given.values()), 'row': {'nth': n, 'given': [], 'named': {k: ser(v) for k, v in given.items()}}, 'asked': len(asked), 'printed': printed.tell(), 'ran': set(), 'gave': [] if flags & (inspect.CO_GENERATOR | inspect.CO_ASYNC_GENERATOR) else None}
        self.open[id(frame)] = call
        self.enter(call)
        self.spent[key] = self.spent.get(key, 0.0) + real_now() - since

    def enter(self, call):
        """(What runs from here on is this call's. When two threads are in one at the same time, nobody can say whose.)"""
        me = threading.get_ident()
        call['outer'] = set(ran)
        ran.clear()
        self.active.setdefault(me, []).append(call)
        if len(self.active) > 1:
            for all in self.active.values():
                for x in all:
                    x['mixed'] = True
        if restart_marks:
            restart_marks()

    def leave(self, call):
        mine = self.active.get(threading.get_ident(), [])
        if call in mine:
            mine.remove(call)
        if not mine:
            self.active.pop(threading.get_ident(), None)
        call['ran'] |= ran
        ran.update(call['outer'])

    def yields(self, code, frame, value):
        call = self.open.get(id(frame))
        if call:
            self.leave(call)
            if call['gave'] is not None:
                call['gave'].append(ser(value))

    def resumes(self, code, frame, _):
        call = self.open.get(id(frame))
        if call:
            self.enter(call)

    def returns(self, code, frame, value):
        self.ends(frame, lambda gave: {'ok': True, 'value': ser(value) if gave is None else {'gave': gave, 'ended': ser(value)}})

    def fails(self, code, frame, e):
        # (A generator that is asked for no more has not failed.)
        self.ends(frame, lambda gave: {'ok': False, 'error': error_of(e)} if gave is None or not isinstance(e, GeneratorExit) else {'ok': True, 'value': {'gave': gave}})

    def ends(self, frame, what):
        call = self.open.pop(id(frame), None)
        if call:
            since = real_now()
            self.leave(call)
            self.tell(call, what(call['gave']))
            self.spent[call['key']] += real_now() - since

    def tell(self, call, what):
        did, said = asked[call['asked']:], printed.getvalue()[call['printed']:].decode('utf-8', 'replace')
        lacks = [cut(x) for x in dict.fromkeys(without + lacking)]
        send(json.dumps({'call': self.number, 'test': self.test, 'of': call['key'], **call['row'], **what, 'effects': {'args': [ser(x) for x in call['objects']], **({'calls': did} if did else {})}, **({'printed': said} if said else {}),
                         **({'lacks': lacks} if lacks else {}), **({} if call.get('mixed') else {'ran': sorted(call['ran'])})}, ensure_ascii=True, allow_nan=False).encode('ascii'))

    def test_begins(self, name):
        # (What ran before the first of them is the loading.)
        said, self.told = {'ran': sorted(ran)} if not self.told else {}, True
        ran.clear()
        send(json.dumps({'call': self.number, 'begun': name, **said}).encode('ascii'))
        same_again()
        asked.clear()
        lacking.clear()
        printed.take()
        self.times.clear()
        self.spent.clear()
        self.test, self.since, self.most = name, real_now(), self.left() / 2
        bounded_from(self.most)   # (one that hangs may take half of the time there is, so that others get theirs)

    def test_ends(self, outcome):
        bounded_from(None)
        name, self.test, took = self.test, None, real_now() - self.since
        # (A generator nobody asked for more gave what it gave. Any other call that is still open goes on in another thread.)
        unfinished = {}
        for call in list(self.open.values()):
            if call['gave'] is not None:
                self.test = name
                self.tell(call, {'ok': True, 'value': {'gave': call['gave']}})
                self.test = None
            else:
                unfinished[call['key'][1]] = unfinished.get(call['key'][1], 0) + 1
        self.open.clear()
        self.active.clear()
        if took >= self.most:
            outcome = 'stopped'
        elif self.times:
            self.came += took
        send(json.dumps({'call': self.number, 'ended': name, 'outcome': outcome, 'came': [[*k, n] for k, n in self.times.items()], 'unfinished': unfinished}).encode('ascii'))

    def run(self, number, op):
        self.number, self.seconds, self.begun = number, op['seconds'], real_now()
        try:
            pytest = importlib.import_module('pytest')
        except ImportError as e:
            return {'none': 'pytest cannot be loaded there (%s)' % e}
        suite, only, first, says = self, op.get('only') and set(op['only']), set(op.get('first', [])), {'all': 0, 'ran': 0, 'late': 0, 'broken': []}

        class Told:
            def pytest_sessionstart(self):
                sys.modules.pop('colorama')

            @pytest.hookimpl(trylast=True)
            def pytest_collection_modifyitems(self, config, items):
                if only:
                    items[:] = [x for x in items if x.nodeid in only]
                items.sort(key=lambda x: x.nodeid.split('::')[0] not in first)
                says['all'] = len(items)

            @pytest.hookimpl(tryfirst=True)
            def pytest_runtest_protocol(self, item):
                # (Those that come to the change are run again on the other version, and both once more where they differ: that has to fit in.)
                if suite.left() <= op.get('again', 0) * suite.came:
                    says['late'] += 1
                    return True
                self.outcome = 'passed'
                suite.test_begins(item.nodeid)

            def pytest_runtest_logreport(self, report):
                if report.outcome != 'passed':
                    self.outcome = report.outcome

            def pytest_runtest_logfinish(self):
                says['ran'] += 1
                suite.test_ends(self.outcome)

            def pytest_collectreport(self, report):
                if report.failed:
                    says['broken'].append([report.nodeid, str(report.longrepr).strip().split('\n')[-1][:200]])
        os.chdir(root)
        sys.path.insert(0, root)
        sys.meta_path.insert(0, ThisVersion())
        # (`-n0`: where the project has its tests shared out among several programs, they stay in this one.)
        sys.modules['colorama'] = None   # (pytest asks for it to write in colours, and in Windows it calls the system past Python)
        told = pytest.main([*op.get('args', []), '-s', '-p', 'no:faulthandler', '--maxfail=0', '--continue-on-collection-errors', *(['-n0'] if importlib.util.find_spec('xdist') else []), *op.get('files', [])], plugins=[Told()])
        said = printed.take().get('printed', '')
        return {**says, 'code': int(told), **({'said': said[-600:]} if not says['ran'] else {})}


class ThisVersion(importlib.abc.MetaPathFinder):
    """Who finds a file of the project where it is installed from (`pip install -e`) gets that of this version."""

    def find_spec(self, name, path=None, target=None):
        spec = next((s for f in sys.meta_path if f is not self and hasattr(f, 'find_spec') for s in [f.find_spec(name, path, target)] if s), None)
        home, at = os.path.realpath(job.get('home') or root), spec and spec.has_location and os.path.realpath(spec.origin)
        if not at or not os.path.normcase(at).startswith(os.path.normcase(home + os.sep)) or in_repo(at) or 'site-packages' in at or os.path.normcase(at).startswith(os.path.normcase(os.path.realpath(sys.prefix) + os.sep)):
            return spec
        its = os.path.join(root, os.path.relpath(at, home))
        return importlib.util.spec_from_file_location(name, its, submodule_search_locations=[os.path.dirname(its)] if spec.submodule_search_locations is not None else None) if os.path.exists(its) else None


suite = None
if job.get('noted') and hasattr(sys, 'monitoring'):
    suite = Suite()
    suite.watch()


# ---- what is asked of the guest ----


def at_path(path, start):
    holder = start
    for key in path:
        holder = getattr(holder, key)
    return holder


def method_of(obj, name):
    """A method of an object as a function; a property as one that reads it."""
    reads = plain_isinstance(inspect.getattr_static(type(obj), name, None), (property, functools.cached_property))
    return (lambda: getattr(obj, name)) if reads else getattr(obj, name)


def handout(fn, args):
    """Every function a call gives out: in what it answers, and handed to the functions it was given."""
    handed.clear()
    answer = apply(fn, args)
    if inspect.isawaitable(answer):
        answer = settle(answer)
    own = {'()': answer} if inspect.isfunction(answer) or inspect.ismethod(answer) else {k: v for k, v in answer.items() if inspect.isroutine(v)} if plain_isinstance(answer, dict) else {}
    return dict(own, **handed), lambda: ser([answer, [None if a is ABSENT else a for a in args]])


def given_back(path):
    """It may be written to again: else it stays (on Windows), or keeps what lies in it."""
    if not os.path.islink(path):
        os.chmod(path, 0o700)
        for name in os.listdir(path) if os.path.isdir(path) else ():
            given_back(os.path.join(path, name))


def clear():
    """Each input finds the program where the first one did, and an empty folder."""
    os.chdir(work)
    for name in os.listdir(work):
        full = os.path.join(work, name)
        with contextlib.suppress(OSError):
            given_back(full)
            shutil.rmtree(full) if os.path.isdir(full) and not os.path.islink(full) else os.remove(full)


current = None  # the object used in a sequence: { function name: function }, what can be seen of it, and all it is


def everything(made, module):
    """An object and what its module remembers, private fields too."""
    global hidden
    hidden = True
    try:
        return ser([made, {k: v for k, v in vars(module).items() if k[:2] != '__' and not callable(v) and not plain_isinstance(v, types.ModuleType)}])
    finally:
        hidden = False


def fresh(op):
    global current
    same_again()
    asked.clear()
    module = load(job['file'])
    if op['fresh'] == 'module':
        # (Its own values are what it remembers: the file is loaded anew, beside the one others have.)
        spec = importlib.util.spec_from_file_location(module.__name__, module.__file__)
        module = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(module)
        current = lambda name: getattr(module, name), lambda: ser(types.SimpleNamespace(**{k: v for k, v in vars(module).items() if k[:2] != '__' and not callable(v) and not plain_isinstance(v, types.ModuleType)}))
    elif op['fresh'] == 'answer':
        functions, state = handout(at_path(op['path'], module), arguments(op['make']))
        current = functions.__getitem__, state
    else:
        made = apply(at_path(op['path'], module), arguments(op['make']))
        current = lambda name: method_of(made, name), lambda: ser(made), lambda: everything(made, module)


def step(op):
    args = arguments(op['args'])
    shown = [ser(None if a is ABSENT else a) for a in args]
    asked.clear()
    let_go()
    row, before = {'call': op['step'], 'given': shown}, set(threading.enumerate())
    was = current[2]() if len(current) > 2 else None
    try:
        fn = current[0](op['step'])
        row.update(ok=True, value=read(bounded(lambda: settle(apply(fn, args)), op.get('ms', 1000) / 1000)))
    except Stop:
        row['timeout'] = True
    except BaseException as e:
        row['error'] = error_of(e)
    goes_on = None if row.get('timeout') else afterwards(before)[1]
    if goes_on:
        row['goesOn'] = goes_on
    row.update(asked=list(asked), state=current[1]())
    if was is not None:
        row['idle'] = not asked and current[2]() == was
    return row


def run_probe(op):
    """The body of a function somebody wrote, given load(path from the repository's root) and a temp folder."""
    body = ast.parse(textwrap.dedent(op['probe'])).body
    waits = any(plain_isinstance(n, (ast.Await, ast.AsyncFor, ast.AsyncWith)) for n in ast.walk(ast.Module(body=body, type_ignores=[])))
    whole = ast.parse(('async ' if waits else '') + 'def probe(load, tmp):\n pass')
    whole.body[0].body = body or whole.body[0].body
    space = {}
    exec(compile(ast.fix_missing_locations(whole), '<test>', 'exec'), space)
    return space['probe'](load, work)


def tested(n, i, op, spec, ms):
    made = from_test(op, spec)
    if made is None:
        write({'call': n, 'input': i, 'away': True})
        return
    run, args, kw = made
    shown = {'given': [ser(a) for a in args], 'named': {k: ser(v) for k, v in kw.items()}, 'values': [v.value for v in written(spec['path'], spec['name'])[1]][:40]}
    clear()
    before = quiet
    first = once(run, [*args, *kw.values()], ms)
    again = None if first.get('timeout') else once(run, [*args, *kw.values()], ms)
    still = quiet == before + 2 and again['effects']['args'] == [*shown['given'], *shown['named'].values()]
    write({'call': n, 'input': i, **first, **shown, **({'again': again} if again else {}), **({'still': True} if still else {})})


def answer(n, op, module):
    if 'probe' in op:
        within = []

        def run():
            try:
                return settle(run_probe(op))
            except Exception as e:
                # (Was it the project's code that failed, or the test itself?)
                within.append(any(in_repo(f.f_code.co_filename) for f, _ in walk_tb(e.__traceback__)))
                raise
        row = once(run, [], op.get('ms', job.get('timeoutMs', 3000) * 3), effects=False)
        write({'call': n, 'input': 0, **row, **({'within': True} if any(within) else {})})
        return
    if 'seconds' in op:
        send(json.dumps({'call': n, 'suite': suite.run(n, op) if suite else {'none': 'only Python 3.12 and later say what a test calls, and this is %s' % sys.version.split()[0]}}).encode('ascii'))
        return
    if 'visits' in op:
        visits(n, op)
        return
    if 'step' in op:
        write({'call': n, 'input': 0, 'step': step(op)})
        return
    if 'fresh' in op:
        try:
            fresh(op)
            write({'call': n, 'input': 0, 'state': current[1]()})
        except BaseException as e:
            write({'call': n, 'input': 0, 'error': error_of(e)})
        return
    try:
        fn = at_path(op['path'], module)
        if not callable(fn) or op.get('method') and inspect.getattr_static(fn, op['method'], None) is None:
            raise AttributeError
    except AttributeError:
        write({'call': n, 'missing': True})
        return
    if op.get('shape'):
        arity = [0]

        def run(w):
            if op.get('inner'):
                target = handout(fn, arguments(op['make']))[0][op['inner']]
            elif op.get('method'):
                target = method_of(apply(fn, arguments(op['ctor']) if op.get('ctor') else probes_for(fn, w, 'c')), op['method'])
            else:
                target = fn
            arity[0] = len([p for p in params_of(target) if p.kind not in (p.VAR_KEYWORD, p.VAR_POSITIONAL)])
            settle(apply(target, probes_for(target, w)))
        found = watch(run, op.get('turns', []))
        write({'call': n, 'input': 0, 'arity': arity[0], **found})
        return
    for i, encoded in enumerate(op['inputs']):
        clear()
        ms = job.get('timeoutMs', 3000)
        again, still = None, False
        try:
            given_in = json.loads(encoded)
            if '$test' in given_in:
                if tests_of(given_in['$test']['path']):
                    # (A test takes 2 s at most, one that is turned is run twice; the two calls that follow what a call may take.)
                    tap_at(op)
                    apart(lambda: tested(n, i, op, given_in['$test'], ms), 4 + 3 * ms / 1000)
                else:
                    write({'call': n, 'input': i, 'away': True})
                continue

            def make():
                args = arguments(given_in['args'] if op.get('method') else given_in)
                if not op.get('method'):
                    return None, args
                same_again()
                return bounded(lambda: apply(fn, arguments(given_in['ctor'])), ms / 1000), args
            obj, args = make()
            target, before = method_of(obj, op['method']) if op.get('method') else fn, quiet
            first = once(lambda: apply(target, args), args, ms, self=obj)
            # The same call on the same objects once more: what the first one left in them shows only now.
            if not first.get('timeout'):
                again = once(lambda: apply(target, args), args, ms, self=obj)
            if quiet == before + 2:
                self, anew = make()
                still = again['effects']['args'] == [ser(None if a is ABSENT else a) for a in anew] and again['effects'].get('self') == (None if self is None else ser(self))
                changed_world()
        except Stop:
            first = {'timeout': True}
        except BaseException as e:
            first = {'ok': False, 'error': error_of(e)}
        write({'call': n, 'input': i, **first, **({'again': again} if again else {}), **({'still': True} if still else {})})


def at_start():
    for back in put_back:
        back()
    for do, args in put_off:
        do(*args)


def of_this_version(path):
    """A package that is installed from a folder of the project (`pip install -e`) is there as it is now. The other version has its own."""
    at, home = os.path.normcase(os.path.realpath(path)), os.path.realpath(job.get('home') or root)
    if at != os.path.normcase(home) and not at.startswith(os.path.normcase(home + os.sep)):
        return path
    its = os.path.normpath(os.path.join(root, os.path.relpath(os.path.realpath(path), home)))
    return its if os.path.isdir(its) else path


def main():
    global held_back, begins
    at_start()
    sys.path[:] = [of_this_version(p) for p in sys.path]
    if root not in sys.path:
        sys.path.append(root)
    sys.path.extend(p for p in (os.path.join(root, *d.split('/')) for d in job.get('roots', [])) if p not in sys.path)
    if not job.get('file'):
        # (A test somebody wrote may import the project by its name: this checkout before an installed copy of it.)
        own = [p for p in sys.path if in_repo(os.path.join(p, '.')) or os.path.realpath(p) == root]
        sys.path[:] = sorted(own, key=lambda p: not any(os.path.exists(os.path.join(p, d, '__init__.py')) for d in os.listdir(p))) + [p for p in sys.path if p not in own]
    logging.raiseExceptions = False
    module = None
    if job.get('file'):
        try:
            same_again()
            module = load(job['file'])
        except BaseException as e:
            write({'load': error_of(e), 'held': held_in_loading(e)})
            return
    if stood_in:
        write({'stoodIn': stood_in[:8]})
    # (It writes its requests itself, and does not ask Python's own class to.)
    if 'urllib3.connection' in sys.modules:
        requests_of(sys.modules['urllib3.connection'].HTTPConnection)
    at_load.extend(handed_over)
    without.extend(left_out)
    left = changed_world()[0]
    noted = {'outward': outward.taken()} if outward and not outward.lost else {}
    if outward:
        outward.on = False
    write({'loaded': True, **noted, 'held': held_in_loading(), 'left': {k: short(v) for k, v in left.items() if not isinstance(v, (type, types.FunctionType, StandIn))}})
    lacking.clear()
    held_back, begins = None, float(-(-clock // 1))   # (on a whole second: what the loading took says nothing)
    os.chdir(work)
    n, op = 0, next_line()
    while op is not None:
        answer(n, op, module)
        write({'done': n})
        n, op = n + 1, next_line()


try:
    main()
except BaseException:
    traceback.StackSummary.format = format_trace
    os.write(trouble, traceback.format_exc().encode('utf-8', 'replace'))
finally:
    sink.flush()
    os._exit(0)

// Python: what is known of the library that comes with the language, by its manual: which parts of it leave alone the names that
// a file has. What is in neither list is not of this library, and nothing is known about it. Both together are the
// list that Python 3.12 gives itself (sys.stdlib_module_names), and `imp` of the versions before.
const names = (text) => new Set(text.trim().split(/\s+/));

/** Parts that put no name into a file of the project, nor among those that every file has. */
export const LEAVES = names(`
  __future__ abc aifc argparse array ast asyncio atexit audioop base64 binascii bisect bz2 calendar cgi chunk cmath cmd codecs collections colorsys compileall concurrent configparser contextlib contextvars copy copyreg crypt csv curses dataclasses datetime dbm decimal difflib dis email encodings enum errno
  faulthandler fcntl filecmp fileinput fnmatch fractions ftplib functools genericpath getopt getpass glob graphlib grp gzip hashlib heapq hmac html http imaplib imghdr io ipaddress itertools json keyword linecache locale logging lzma mailbox mailcap math mimetypes mmap msilib msvcrt multiprocessing netrc nis
  nntplib nt ntpath nturl2path numbers opcode operator optparse os ossaudiodev pathlib pickletools pipes platform plistlib poplib posix posixpath pprint pstats pty pwd py_compile pyclbr pydoc_data pyexpat queue quopri random re readline reprlib resource sched secrets select selectors shlex shutil signal smtplib
  sndhdr socket socketserver spwd sqlite3 sre_compile sre_constants sre_parse ssl stat statistics string stringprep struct subprocess sunau symtable sys sysconfig syslog tabnanny tarfile telnetlib tempfile termios textwrap threading time tkinter token tokenize tomllib traceback tracemalloc tty types typing
  unicodedata urllib uu uuid warnings wave weakref webbrowser winreg winsound wsgiref xdrlib xml xmlrpc zipapp zipfile zlib zoneinfo`);
/** The other parts: they run code that is handed to them, find a file by its name, or give every file a name. */
export const REST = names(`antigravity bdb builtins cProfile cgitb code codeop ctypes doctest ensurepip gc gettext idlelib imp importlib inspect lib2to3 marshal modulefinder pdb pickle pkgutil profile pydoc rlcompleter runpy shelve site this timeit trace turtle turtledemo unittest venv zipimport`);
/** Single things in the first list that do put names into a file. */
export const PUTS = { enum: names('global_enum') };

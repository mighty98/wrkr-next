// Python: which names a file certainly has. A program can put a name into a file while it runs, its own or another one; so every
// way in which this file, or one that takes it in, could do that has to be ruled out.
import { EVERYBODY } from '../../everybody.mjs';
import { languageOf } from '../../load.mjs';
import { inOrder, which } from '../../which/python.mjs';
import { deny, stop } from '../files.mjs';
import { LEAVES, PUTS, REST } from './library.mjs';
import { Touches } from './touches.mjs';
import { givenIn, meaning, others, put, role } from './names.mjs';

/** What the language gives to every file and what does nothing to the names of one (library, "Built-in Functions", "Built-in Constants", "Built-in Exceptions"). */
const HARMLESS = new Set(`abs aiter all anext any ascii bin bool breakpoint bytearray bytes callable chr classmethod compile complex dict dir divmod enumerate filter float format frozenset getattr hasattr hash help hex id input int isinstance issubclass iter len list map max memoryview min next object oct open ord pow print
  property range repr reversed round set slice sorted staticmethod str sum super tuple type zip NotImplemented Ellipsis __debug__ __name__ __file__ __doc__ __package__ __path__ copyright credits license quit exit setattr delattr
  BaseException BaseExceptionGroup Exception ExceptionGroup ArithmeticError AssertionError AttributeError BlockingIOError BrokenPipeError BufferError BytesWarning ChildProcessError ConnectionAbortedError ConnectionError ConnectionRefusedError ConnectionResetError DeprecationWarning EOFError EncodingWarning EnvironmentError
  FileExistsError FileNotFoundError FloatingPointError FutureWarning GeneratorExit IOError ImportError ImportWarning IndentationError IndexError InterruptedError IsADirectoryError KeyError KeyboardInterrupt LookupError MemoryError ModuleNotFoundError NameError NotADirectoryError NotImplementedError OSError OverflowError
  PendingDeprecationWarning PermissionError ProcessLookupError PythonFinalizationError RecursionError ReferenceError ResourceWarning RuntimeError RuntimeWarning StopAsyncIteration StopIteration SyntaxError SyntaxWarning SystemError SystemExit TabError TimeoutError TypeError UnboundLocalError UnicodeDecodeError UnicodeEncodeError
  UnicodeError UnicodeTranslateError UnicodeWarning UserWarning ValueError Warning ZeroDivisionError`.split(/\s+/));
/** What `sys` has that leaves the names of files alone (library, "sys"). */
const SYS = new Set(`abiflags addaudithook api_version argv audit base_exec_prefix base_prefix builtin_module_names byteorder call_tracing copyright displayhook dont_write_bytecode exc_info excepthook exception exec_prefix executable exit flags float_info float_repr_style get_int_max_str_digits getdefaultencoding getfilesystemencoding
  getrecursionlimit getrefcount getsizeof getswitchinterval hash_info hexversion implementation int_info intern maxsize maxunicode orig_argv path platform prefix ps1 ps2 pycache_prefix set_int_max_str_digits setrecursionlimit setswitchinterval stderr stdin stdout stdlib_module_names thread_info version version_info warnoptions
  __stderr__ __stdin__ __stdout__`.split(/\s+/));
const SOURCE = { ends: ['.py'], not: /^$/ };
/** What leads from a function, a class or a frame to all names of a file, or to those that every file has (reference, "The standard type hierarchy"). */
const SPACES = ['__globals__', '__builtins__', 'f_globals', 'f_builtins', 'f_locals'];
export const folder = (p) => p.slice(0, p.lastIndexOf('/') + 1);

export class Modules {
  constructor(files) { this.files = files; this.touches = new Touches(this); }
  file(path, from, node) { return this.files.of(path, 'python', from, node); }
  /** The one file of the project behind an import, or a stop. */
  target(file, i, node) {
    return this.file(this.files.one('python', i, file, node), file, node);
  }
  /** What stands behind `from a import *`: [file], for each at the top of a file. */
  stars(file) {
    return [...file.root.all()].filter((n) => n.type === 'import_from_statement').flatMap((s) => s.parts.filter((n) => !n.field && (n.type === 'wildcard_import' || stop(file, n)))).map((n) => this.target(file, { from: n.up.at('module_name').text.replace(/\s+/g, ''), name: '*' }, n));
  }

  /** Can a program put a name into this file while it runs, from the file itself? Stops when it can. */
  still(file) {
    file.keep('still', () => {
      // (a name that not even the language has ends the program where it is used)
      for (const [name, n] of others(file)) if (EVERYBODY.python.has(name) && !HARMLESS.has(name)) stop(file, n, `${name} can put names into the file`);
      for (const n of file.root.all()) {
        if (n.type !== 'attribute') continue;
        const o = n.at('object'), name = n.at('attribute').text, from = o.type === 'identifier' ? meaning(file, o, o.text).filter((d) => d.how === 'import').map((d) => source(d)) : [];
        if (name === '__dict__' || from.some((s) => !this.leaves(file, s, name))) stop(file, n, `${n.text} can put names into a file`);
      }
      for (const n of file.root.all()) if (n.type === 'import_from_statement') for (const k of n.kids.filter((x) => x.field === 'name')) if (!this.leaves(file, n.at('module_name').text.replace(/\s+/g, ''), (k.type === 'aliased_import' ? k.at('name') : k).text)) stop(file, n, 'what it takes in can put names into a file');
      return true;
    });
  }
  /** Does this part of the language's own library leave the names of files alone? (What a library from elsewhere does is not known, and said: docs/HEURISTICS.md.) */
  leaves(file, from, name) {
    const top = from.split('.')[0];
    return !top || this.ours(top, file.path) || (top === 'sys' ? SYS.has(name) || from.includes('.') : !REST.has(top) && !PUTS[top]?.has(name));
  }
  /** Is the first part of an address certainly one of the project, for the file that has it? */
  ours(top, path) { const l = this.files.r.dotted.get(top); return !!l && !which(l, top, path, this.files.r).unsure; }
  /** Can another file of the project put this name into it? Each that takes the file in as a whole is looked at, and each that puts something under this name anywhere. What a test puts there is there in that test. */
  reached(file, name, asker) {
    this.touches.none(file, name, asker);
    const { r, paths, rest } = this.files, takers = r.around?.files?.size ? [...r.around.takers([file.path]), ...rest] : paths;
    for (const p of takers) if (languageOf(p) === 'python' && p !== file.path && (p === asker || !this.files.run(p))) this.handed(this.file(p, file, null), file, name);
    // (and through what a function or a frame knows of the file it is in)
    for (const { from, node } of this.places(SPACES, asker)) if (!looked(from, node)) stop(from, node, `${node.text} can put ${name} into ${file.path}`);
    for (const { from, node, v } of this.calls.puts(name, file, asker)) if (v.module === file) stop(from, node, `${name} is given another value here`);
    for (const { from, node, v } of this.calls.puzzles(file, asker)) if (v.module === file) stop(from, node, `${name} can be given a value here`);
  }
  /** Stops where `from`, which can take in `file` as a whole, lets go of it. */
  handed(from, file, name) {
    for (const s of from.root.all()) {
      const whole = s.type === 'import_statement', source = !whole && s.type === 'import_from_statement' && s.at('module_name').text.replace(/\s+/g, '');
      if (whole || source) for (const n of s.kids.filter((k) => k.field === 'name')) {
        const own = n.type === 'aliased_import' ? n.at('name') : n, full = whole ? own.text : source.endsWith('.') ? `${source}${own.text}` : `${source}.${own.text}`;
        if (!this.files.behind('python', { from: full, name: '*' }, from.path).includes(file.path)) continue;
        const as = n.type === 'aliased_import' ? n.at('alias').text : own.parts[0].text;
        for (const at of from.written(as, new Set(['identifier']))) {
          if (role(from, at) !== 'use') continue;
          let x = at;
          while (x.up.type === 'attribute' && x.field === 'object') { x = x.up; if (/^__\w+__$/.test(x.at('attribute').text) && (x.at('attribute').text === '__dict__' || put(from, x))) stop(from, x, `it can put ${name} into ${file.path}`); }
          if (x === at || x.text === full) stop(from, x.up, `it can put something into ${file.path}`);
        }
      }
    }
  }

  /** Every place where a file of the program writes one of these words as a name: { from, node }. (What a test does is so in that test.) */
  * places(words, asker) {
    for (const w of words) for (const p of this.files.having(w)) if (languageOf(p) === 'python' && (p === asker || !this.files.run(p))) {
      const from = this.file(p);
      for (const n of from.written(w, new Set(['identifier']))) yield { from, node: n.up.type === 'attribute' && n.field === 'attribute' ? n.up : n };
    }
  }
  /**
   * Can anybody put a name among those that the language gives to every file? A file of the project does it through `builtins`.
   * And whatever is not of the project can do it by itself (`gettext.install`): only of the library that comes with the language
   * it is known what does not.
   */
  everybodys(file) {
    for (const { from, node: n } of this.places(['builtins'], file.path)) if (n.up.type !== 'dotted_name' && (n.up.type !== 'attribute' || n.field !== 'object' || put(from, n.up) || n.up.at('attribute').text === '__dict__')) stop(from, n.up, 'it can put a name among those that every file has');
    for (const { from, node } of this.places(SPACES, file.path)) if (!looked(from, node)) stop(from, node, `${node.text} can put a name among those that every file has`);
    this.outside ||= this.takesIn();
    if (this.outside.length) stop({ path: this.outside[0].path }, this.outside[0], `${this.outside[0].from} is taken in, and can give a name to every file`);
  }
  /** What the program takes in from elsewhere, and is not known to leave the names of every file alone: [{ path, line, from }]. Read as text, line by line: of thousands of files no trees are made for it. */
  takesIn() {
    const out = [];
    for (const [path, text] of this.files.texts(this.files.paths.filter((p) => p.endsWith('.py') && !this.files.run(p)))) for (const [i, l] of text.split('\n').entries()) for (const [, one, many] of l.matchAll(/(?:^|[;:])\s*(?:from\s+([\w.]+)\s*import\b|import\s+([\w.,\s\\]+))/g)) for (const from of one ? [one] : many.split(',').map((x) => x.trim().split(/\s/)[0])) {
      const top = from.split('.')[0];
      if (top && top !== 'sys' && top !== 'builtins' && !LEAVES.has(top) && !this.ours(top, path)) out.push({ path, line: i + 1, from });
    }
    return out;
  }

  /** What gives this name in a file, to whoever takes it from there: [{ file, node, how }]; empty when it certainly does not have it. `star`: to `import *`. */
  given(file, name, star = false, seen = []) {
    if (seen.includes(file)) return [];
    if (/^__\w+__$/.test(name)) stop(file, null, `every file has ${name}`);
    if (star) {
      const all = givenIn(file, '__all__');
      if (all.length > 1 || (all.length && all[0].node.type !== 'assignment')) stop(file, all[0].at);
      if (all.length) { const l = all[0].node.at('right'); if (!/^(list|tuple)$/.test(l?.type) || l.parts.some((s) => s.type !== 'string' || s.parts.some((k) => !/^string_(start|content|end)$/.test(k.type)))) stop(file, all[0].at); if (!l.parts.some((s) => s.parts.filter((k) => k.type === 'string_content').map((k) => k.text).join('') === name)) return []; }
      else if (name.startsWith('_')) return [];
    }
    const own = givenIn(file, name).filter((d) => d.scope.type === 'module').map((d) => ({ ...d, file }));
    if (own.length) return own;
    const hook = givenIn(file, '__getattr__').find((d) => d.scope.type === 'module');
    if (hook) stop(file, hook.at, `${file.path} answers to every name`);
    if (/(^|\/)__init__\.py$/.test(file.path)) { const at = `${folder(file.path)}${name}`, beside = this.files.paths.find((p) => p.startsWith(`${at}.`) || p.startsWith(`${at}/`)); if (beside) return [{ file, how: 'module', path: beside }]; for (const p of inOrder(at)) this.files.unseen(file, null, p, SOURCE); }
    this.still(file);
    return this.stars(file).flatMap((f) => this.given(f, name, true, [...seen, file]));
  }
  /** Does a file certainly not have this name? True, or a stop. */
  gone(file, name, asker) {
    if (this.given(file, name).length) deny(file, file.root, `${name} is there`);
    // (`pay.pyx` beside pay.py is built to what comes before it: reference, importlib.machinery.EXTENSION_SUFFIXES)
    const at = file.path.replace(/py$/, ''), built = this.files.paths.find((p) => p.startsWith(at) && !/\.pyi?$/.test(p) && (/\.(so|pyd)$/.test(p) || this.files.having(name).includes(p)));
    if (built) stop(file, file.root, `${built} can be what is taken`);
    this.reached(file, name, asker);
    return true;
  }
}
/** Is what holds the names of a file only looked at here: `f.f_globals['x']`, `f.f_globals.get('x')`? */
function looked(file, n) {
  const u = n.up;
  if (u.type === 'subscript' && u.at('value') === n) return !put(file, u);
  return u.type === 'comparison_operator' || (u.type === 'attribute' && n.field === 'object' && u.at('attribute').text === 'get');
}
/** The module that a name was taken in as, or from: `import sys`, `from os import path`. */
function source(d) {
  const statement = [...d.node.around()].find((u) => u.type === 'import_statement' || u.type === 'import_from_statement'), own = d.node.type === 'aliased_import' ? d.node.at('name') : d.node;
  return statement.type === 'import_statement' ? own.text : `${statement.at('module_name').text}.${own.text}`;
}

// Python: who touches a file while the program runs, or the way files are found, in a form that cannot be followed? Asked once of
// the whole project, wherever a name of a file is about to be called certain: a test, or what belongs to the tests, can do it too.
import { languageOf } from '../../load.mjs';
import { Undecided, stop } from '../files.mjs';
import { meaning, put, scopeOf } from './names.mjs';

const NAME = new Set(['identifier']);
/** What the language gives to every file and what does nothing to the names of one (library, "Built-in Functions", "Built-in Constants", "Built-in Exceptions"). */
export const HARMLESS = new Set(`abs aiter all anext any ascii bin bool breakpoint bytearray bytes callable chr classmethod compile complex dict dir divmod enumerate filter float format frozenset getattr hasattr hash help hex id input int isinstance issubclass iter len list map max memoryview min next object oct open ord pow print
  property range repr reversed round set slice sorted staticmethod str sum super tuple type zip NotImplemented Ellipsis __debug__ __name__ __file__ __doc__ __package__ __path__ copyright credits license quit exit setattr delattr __import__
  BaseException BaseExceptionGroup Exception ExceptionGroup ArithmeticError AssertionError AttributeError BlockingIOError BrokenPipeError BufferError BytesWarning ChildProcessError ConnectionAbortedError ConnectionError ConnectionRefusedError ConnectionResetError DeprecationWarning EOFError EncodingWarning EnvironmentError
  FileExistsError FileNotFoundError FloatingPointError FutureWarning GeneratorExit IOError ImportError ImportWarning IndentationError IndexError InterruptedError IsADirectoryError KeyError KeyboardInterrupt LookupError MemoryError ModuleNotFoundError NameError NotADirectoryError NotImplementedError OSError OverflowError
  PendingDeprecationWarning PermissionError ProcessLookupError PythonFinalizationError RecursionError ReferenceError ResourceWarning RuntimeError RuntimeWarning StopAsyncIteration StopIteration SyntaxError SyntaxWarning SystemError SystemExit TabError TimeoutError TypeError UnboundLocalError UnicodeDecodeError UnicodeEncodeError
  UnicodeError UnicodeTranslateError UnicodeWarning UserWarning ValueError Warning ZeroDivisionError`.split(/\s+/));
/** What runs a text as a part of the program (library, "Built-in Functions"). */
const RUNS = new Set(['exec', 'eval', 'compile']);
/** What stands for the way files are found (library, "sys"). */
const FINDS = ['meta_path', 'path_hooks', 'path_importer_cache'];
/** What a dictionary does when it is only asked. */
export const ASKS = new Set(['get', 'keys', 'items', 'values', 'copy']);
/** Functions of the library that are handed the folders of a package and look for files there ("pkgutil"). */
const READS = new Set(['pkgutil.walk_packages', 'pkgutil.iter_modules', 'pkgutil.extend_path']);

/** The text of a literal; null when it is none, or not all of it stands there. */
export const literal = (n) => (n?.type === 'string' && n.parts.every((x) => /^(string_(start|content|end))$/.test(x.type)) ? n.parts.filter((x) => x.type === 'string_content').map((x) => x.text).join('') : null);
/** What an import gives a name: `sys`, `importlib.import_module`; null for anything else. */
export function source(file, n) {
  if (n.type === 'attribute') { const o = source(file, n.at('object')); return o && `${o}.${n.at('attribute').text}`; }
  if (n.type !== 'identifier') return null;
  const l = meaning(file, n, n.text);
  if (l.length !== 1 || l[0].how !== 'import') return null;
  const d = l[0], statement = [...d.node.around()].find((u) => u.type === 'import_statement' || u.type === 'import_from_statement'), own = d.node.type === 'aliased_import' ? d.node.at('name') : d.node;
  return statement.type === 'import_statement' ? (d.node.type === 'aliased_import' ? own.text : own.parts[0].text) : `${statement.at('module_name').text.replace(/\s+/g, '')}.${own.text}`;
}

export class Touches {
  constructor(modules) { this.modules = modules; this.files = modules.files; this.kept = null; this.said = new Map(); }

  /** Stops where a line of the project can put `name` into the file at `path`, or another file in its place. */
  none(path, name) {
    const own = this.addresses(path), halt = (t, what) => stop({ path: t.path }, t, what);
    this.kept ||= [...this.finders(), ...this.folders(), ...this.imports(), ...this.registers()];
    for (const t of this.kept) {
      if (t.key === undefined) halt(t, t.what);   // (it can be any file)
      if (t.key === null ? t.path === path : own.some((a) => a === t.key || a.startsWith(`${t.key}.`))) halt(t, `${t.what} ${path}`);
    }
    for (const t of this.spoken(path, own, name)) halt(t, t.what);
  }
  /** Every address that a file can go by: from each folder on that is no package itself. */
  addresses(path) { const l = path.replace(/\.py$/, '').replace(/\/__init__$/, '').split('/'); return l.map((_, i) => l.slice(i).join('.')).filter((_, i) => !i || !this.files.known.has(`${l.slice(0, i).join('/')}/__init__.py`)); }
  * trees(words) { for (const p of new Set(words.flatMap((w) => this.files.having(w)))) if (languageOf(p) === 'python') yield this.modules.file(p); }

  /** Who changes how files are found. */
  finders() {
    const out = [];
    for (const from of this.trees(FINDS)) for (const w of FINDS) for (const n of from.written(w, NAME)) if (n.up.type !== 'keyword_argument') out.push({ path: from.path, line: n.line, what: `${w} changes how files are found` });
    return out;
  }
  /** Who says that the files of a package are elsewhere (`__path__`; reference, 5.4.1): who gives it another value, calls something on it or hands it on. To read it changes nothing. */
  folders() {
    const out = [];
    for (const from of this.trees(['__path__'])) for (const n of from.written('__path__', NAME)) {
      const own = n.up.type !== 'attribute' || n.field !== 'attribute', x = own ? n : n.up, u = x.up;
      if (!this.written(from, x) && !(u.type === 'subscript' && this.written(from, u)) && !(u.type === 'attribute' && u.up.type === 'call' && u.field === 'function') && !(u.type === 'argument_list' && !this.reads(from, u.up)) && u.type !== 'assignment') continue;
      for (const key of own && from.path.endsWith('/__init__.py') ? this.addresses(from.path) : [undefined]) out.push({ path: from.path, line: n.line, key, what: 'the package can say here that its files are elsewhere, so another one can come before' });
    }
    return out;
  }
  /** Does what is called here only read what it is handed? */
  reads(from, call) { const f = call.at('function'); return HARMLESS.has(this.word(from, f)) || READS.has(source(from, f)); }
  /** The word of the language behind this, or null: `__import__`, `builtins.__import__`, or a name that was given one once. */
  word(file, n) {
    if (n.type === 'attribute') return source(file, n.at('object')) === 'builtins' ? n.at('attribute').text : null;
    const l = n.type === 'identifier' ? meaning(file, n, n.text) : null, d = l?.length === 1 && l[0].node?.type === 'assignment' && l[0].node.at('left') === l[0].at ? l[0].node.at('right') : null;
    return !l ? null : !l.length ? n.text : d ? this.word(file, d) : /^builtins\.(\w+)$/.exec(source(file, n))?.[1] || null;
  }
  /** Who puts something of its own in the place of `__import__`, by which every file is taken in. Not where that gives back what `__import__` itself gives for the same. */
  imports() {
    const out = [];
    for (const from of this.trees(['__import__'])) for (const { node } of this.modules.calls.written(from, '__import__')) {
      const to = node.type === 'attribute' ? (node.up.type === 'assignment' ? node.up.at('right') : null) : node.at('arguments').parts.at(-1), l = to?.type === 'identifier' ? meaning(from, to, to.text) : [];
      if (l.length !== 1 || l[0].how !== 'function' || !this.passes(from, l[0].node)) out.push({ path: from.path, line: node.line, what: 'it takes the place of what every file is taken in by' });
    }
    return out;
  }
  passes(file, f) {
    const name = (p) => (p.type === 'identifier' || /splat/.test(p.type) ? p : p.at('name') || p.parts[0]).text, own = f.at('parameters').parts.map(name).join(), all = [...f.at('body').all()].filter((n) => scopeOf(n) === f);
    const back = all.filter((n) => n.type === 'return_statement').map((n) => n.parts[0]);
    return back.length > 0 && back.every((c) => c?.type === 'call' && this.word(file, c.at('function')) === '__import__' && c.at('arguments').parts.map((a) => a.text).join() === own);
  }
  /** What is put into `sys.modules`, the list of the files that are loaded, or into a file that is taken from there: { path, line, what, key }, `key` the address, null for the file itself; none where it is not known. Places that only look are left out, and so are those that take one out: it is loaded again. (A name that is put on a file from there under an address that is worked out is met where the name is put, calls.mjs.) */
  registers() {
    const out = [];
    for (const from of this.trees(['modules'])) {
      const add = (n, key) => out.push({ path: from.path, line: n.line, key, what: key === undefined ? 'it can put another file in the place of any' : 'it can put something into' });
      for (const n of from.written('modules', NAME)) {
        const at = n.up.type === 'attribute' && n.field === 'attribute' ? n.up : n, o = at === n ? null : at.at('object');
        if (o ? source(from, o) !== 'sys' && !/(^|\.)sys$/.test(o.text) : source(from, n) !== 'sys.modules' || n.up.type === 'dotted_name') continue;
        const u = at.up, called = u.type === 'attribute' && at.field === 'object' && u.up.type === 'call' && u.field === 'function' ? u.at('attribute').text : null, args = called ? u.up.at('arguments').parts : [];
        if (['comparison_operator', 'for_statement', 'for_in_clause'].includes(u.type) || (u.type === 'argument_list' && this.reads(from, u.up)) || /^(keys|items|values|copy|pop|clear)$/.test(called)) continue;
        const [whole, k] = u.type === 'subscript' && at.field === 'value' ? [u, u.at('subscript')] : called === 'get' ? [u.up, args[0]] : [];
        if (!whole) { add(at, undefined); continue; }
        const key = k?.type === 'identifier' && k.text === '__name__' ? null : literal(k) ?? undefined, part = whole.up.type === 'attribute' && whole.field === 'object' ? whole.up : null;
        // (one that is only looked at: whatever it is, or `sys.modules["shop"].z`)
        if (whole.up.type === 'delete_statement' || (part ? !/^__\w+__$/.test(part.at('attribute').text) && !this.written(from, part) : key === undefined && !this.written(from, whole))) continue;
        add(at, key);
      }
      // `sys` itself handed on: then its list goes along
      for (const n of from.written('sys', NAME)) if (source(from, n) === 'sys' && !(n.up.type === 'attribute' && n.field === 'object') && !['dotted_name', 'aliased_import'].includes(n.up.type)) add(n, undefined);
    }
    return out;
  }
  written(from, n) { try { return put(from, n); } catch (e) { if (e instanceof Undecided) return true; throw e; } }

  /** Where a text is run that can change `name` (of one that does not stand there it is only said of the file it is run in), or the address of this file, or of the name in it, is written as a text and handed to something that may load it (`patch("shop.pay.go", f)`). */
  * spoken(path, own, name) {
    const words = [...own.map((a) => a.split('.').at(-1)), name].map((w) => new RegExp(`(?<!\\w)${w}(?!\\w)`));
    this.runs ||= this.#runs();
    for (const t of this.runs) if (t.text === null ? t.path === path : words.some((w) => w.test(t.text))) yield { ...t, what: `it runs a text, which can change ${name}` };
    if (!this.said.has(path)) this.said.set(path, this.#said(own));
    for (const t of this.said.get(path)) if (own.includes(t.text) || own.some((a) => t.text === `${a}.${name}` || t.text === `${a}:${name}`)) yield { ...t, what: `${t.text} is written as a text, and what is done with it is not known` };
  }
  /** Every text that the program runs: { path, line, text }, `text` null where it does not stand there. */
  #runs() {
    const out = [];
    for (const from of this.trees([...RUNS])) for (const w of RUNS) for (const n of from.written(w, NAME)) {
      const f = n.up.type === 'attribute' && n.field === 'attribute' ? n.up : n;
      if (f.up.type === 'call' && f.field === 'function' && this.word(from, f) === w) out.push({ path: from.path, line: n.line, text: literal(f.up.at('arguments').parts[0]) });
    }
    return out;
  }
  /** Every text of the program that begins with one of these addresses, and that something is done with: { path, line, text }. */
  #said(own) {
    const out = [], ours = (t) => own.some((a) => t === a || t.startsWith(`${a}.`) || t.startsWith(`${a}:`)), could = new RegExp(`["'](${own.map((a) => a.replaceAll('.', '\\.')).join('|')})(?!\\w)`);
    const l = [...new Set(own.flatMap((a) => this.files.having(a.split('.').at(-1))))].filter((p) => languageOf(p) === 'python');
    for (const [path, text] of this.files.texts(l)) if (text && could.test(text)) {
      const from = this.modules.file(path);
      for (const n of from.root.all()) {
        const t = n.type === 'string' ? literal(n) : null;
        if (t === null || !ours(t) || n.up.type === 'expression_statement') continue;
        const call = n.up.type === 'argument_list' ? n.up.up : n.up.type === 'keyword_argument' ? n.up.up.up : null, to = call?.type === 'call' ? source(from, call.at('function')) : null, top = to?.split('.')[0];
        // (one word can be anything: it is an address where it is handed to code that is not read)
        if (!/[.:]/.test(t) && !(top && !this.modules.ours(top, path)) && call?.at('function').text !== '__import__') continue;
        out.push({ path, line: n.line, text: t });
      }
    }
    return out;
  }
}

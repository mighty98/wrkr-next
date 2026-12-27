// JavaScript: which files are programs of their own. A class, a prototype and the global object belong to one running program: a
// file of another one changes nothing in it, whatever it does, and does not have to be read. What yarn's settings name as yarn
// itself is started by yarn. It is in the project's program all the same where a file of the project can load it, so every load
// whose address, or whose text, is only known while the program runs is asked: can it lead there?
import { posix } from 'node:path';
import YAML from 'yaml';
import { scriptsOf } from '../../html.mjs';
import { languageOf } from '../../load.mjs';
import { codeOf, isMarkup } from '../../markup.mjs';
import { Undecided, stop } from '../files.mjs';
import { FUNCTIONS, NAMES, bare, declarationsOf, fragment, meaning, outer, put } from './names.mjs';

/** A part of an address that is only known while the program runs. It can hold anything, `../` too. */
const OPEN = null;
/** How many source files are looked through at a time: it says how much memory that takes, never what is found. */
const STEP = 500;
/** What a file has to write to load another one, or to run a text: only such a file is read in full. (Behind a name no other word can stand on the same line, but for the operators that are words: what has one is a sentence.) */
const LOADS = /\bimport\s*(\/\*[^]*?\*\/\s*|\/\/[^\n]*\n\s*)*\(|\bimport\s*\.\s*meta\s*\.\s*glob|\b(require|createRequire|_load|importScripts|eval)\b(?![ \t]+(?!(as|satisfies|in|instanceof)\b)\w)|\bFunction\s*\(|(['"`])script\4|<[sS]cript\b|['"]node:test['"]|(\b(from|import)|\()\s*['"](node:)?(vm|repl|inspector(\/promises)?|module)['"]/;
/** A load of an address that is written there whole: whoever writes the name of the file is found by that name. (Not of the modules of Node that load or run something themselves.) */
const SAID = /\b(import|require)\s*\(\s*((\/\*[^]*?\*\/|\/\/[^\n]*\n)\s*)*(?<quote>['"])(?!(node:)?(vm|repl|inspector(\/promises)?|module|test)['"])[^'"\\\n]*\k<quote>\s*,?\s*\)/g;
const loads = (text) => LOADS.test(text.replace(SAID, ''));
/** What a template puts in or does (html.mjs). */
const TAGS = /\{\{[^]*?\}\}|\{%[^]*?%\}|\{#[^]*?#\}|<%[^]*?%>|<\?[^]*?\?>/;
/** Node's own modules that load a file or run a text in the program that takes them in (loads.test.mjs asks Node for them; what `repl` and `inspector` run comes in another way, by Node's manual). */
const RUNS = /^(node:)?(vm|repl|inspector(\/promises)?|module)$|^node:test$/;
/** What can be taken from `module` without a way to load anything; what `createRequire` gives is followed. */
const TELLS = new Set(['builtinModules', 'isBuiltin', 'createRequire']);
/** What is asked of `require` without loading anything (Node's manual, "Modules"). */
const ASKS = new Set(['resolve', 'main', 'cache', 'extensions']);

export class Tools {
  constructor(names) { this.names = names; }

  /** Is this file a program of its own, which no file of the project can load? Stops where one can. */
  apart(path, file, node) {
    const by = this.named().get(path), { files } = this.names;
    if (!by) return false;
    const { name } = posix.parse(path), writes = files.having(name).find((p) => p !== by && p !== path && !this.named().has(p));
    if (writes) stop({ path: writes }, null, `${name} is written here, so ${path} can be a part of the program`);
    for (const l of this.loads(file, node)) if (l.ways.some((parts) => leads(parts, path))) stop(l.file, l.node, `what is loaded here is only known while the program runs, and can be ${path}`);
    return true;
  }
  /** The files that yarn's settings name as yarn itself (`yarnPath`) and as what it takes in (`plugins`), with the file that says so: yarn starts them, in a process of its own (yarn's manual, "Settings"). */
  named() {
    const { files } = this.names;
    return files.keep('yarn', () => {
      const by = files.paths.filter((p) => /(^|\/)\.yarnrc(\.yml)?$/.test(p)), out = new Map();
      files.fetch(by);
      for (const p of by) {
        const text = files.text(p) || '', at = (x) => typeof x === 'string' && out.set(posix.join(posix.dirname(p), x), p);
        if (!p.endsWith('.yml')) { at(/^\s*yarn-path\s+"?([^"\n]+?)"?\s*$/m.exec(text)?.[1]); continue; }
        let y = null;
        try { y = YAML.parse(text); } catch { continue; }
        at(y?.yarnPath);
        for (const g of [y?.plugins || []].flat()) at(g?.path || g);
      }
      return out;
    });
  }
  /** Every load of the project whose address is not simply written there: [{ file, node, ways }], each way a list of texts and OPEN. */
  loads(file, node) {
    const { files } = this.names;
    return files.keep('loads', () => {
      const all = files.paths.filter((p) => languageOf(p) === 'ecma' && !this.named().has(p)), out = [];
      for (let i = 0; i < all.length; i += STEP) for (const [p, text] of files.texts(all.slice(i, i + STEP))) {
        const put = (f, n, ways) => out.push({ file: f, node: n, ways });
        if (!isMarkup(p)) { if (loads(text)) this.#of(this.names.file(p, file, node), put); continue; }
        this.#page(p, text, put);
        const code = (t) => codeOf(p, t).text;
        if (loads(code(text))) this.#of(files.of(p, 'typescript', file, node, code), put);
      }
      return out;
    });
  }
  /** The scripts that a page names. What a template puts in is only known while the program runs, in an address and in the code. */
  #page(path, text, put) {
    for (const x of scriptsOf(text)) {
      const at = { line: text.slice(0, x.at).split('\n').length };
      if (TAGS.test(x.attrs.src || '')) put({ path }, at, [x.attrs.src.split(TAGS).flatMap((t, i) => (i ? [OPEN, t] : [t]))]);
      if (TAGS.test(x.code) && loads(x.code)) put({ path }, at, [[OPEN]]);
    }
  }
  #of(file, put) {
    for (const n of file.root.all()) {
      const key = `${n.up?.type}.${n.field}`, args = n.type === 'call_expression' || n.type === 'new_expression' ? n.at('arguments')?.parts || [] : [];
      const address = (e) => put(file, n, e && e.type !== 'spread_element' ? this.ways(file, e) : [[OPEN]]);
      if (n.type === 'call_expression') {
        const f = bare(n.at('function')), called = f.type === 'member_expression' ? f.at('property').text : f.text;
        if (f.type === 'import' || called === 'require' || called === '_load' || called === 'importScripts') address(args[0]);
        else if (f.type === 'member_expression' && called === 'context' && bare(f.at('object')).text === 'require') address(null);
        else if (/^glob(Eager)?$/.test(called) && f.type === 'member_expression' && f.at('object').text === 'import.meta') for (const e of args[0]?.type === 'array' ? args[0].parts : args.slice(0, 1)) put(file, n, this.ways(file, e).map((w) => w.flatMap((t) => (t === OPEN ? [t] : t.split(/[*?{}[\]()!]+/).flatMap((x, i) => (i ? [OPEN, x] : [x]))))));
      }
      if ((n.type === 'call_expression' && /^(eval|Function)$/.test(bare(n.at('function')).text)) || (n.type === 'new_expression' && n.at('constructor').text === 'Function')) {
        if (args.some((a) => fragment(a) === null || LOADS.test(fragment(a)))) put(file, n, [[OPEN]]);
      } else if (n.type === 'string' && fragment(n) === 'script') this.#script(file, n, put);
      else if (n.type === 'string' && RUNS.test(fragment(n) || '') && (n.up.type === 'import_statement' || n.up.type === 'arguments') && more(file, n)) put(file, n, [[OPEN]]);
      else if (NAMES.has(n.type) && n.text === 'require' && !this.#asked(n, key)) { if (!known(file, n).some((d) => d.node === n.up)) put(file, n, [[OPEN]]); }
      else if ((NAMES.has(n.type) || n.type === 'property_identifier') && n.text === 'createRequire' && !(key === 'import_specifier.name' && !n.up.at('alias')) && n.type !== 'shorthand_property_identifier_pattern' && !this.#kept(outer(n.type === 'property_identifier' ? n.up : n))) put(file, n, [[OPEN]]);
      else if ((n.type === 'jsx_opening_element' || n.type === 'jsx_self_closing_element') && /^[sS]cript$/.test(n.at('name')?.text)) {
        for (const a of n.parts) if (a.type === 'jsx_expression') put(file, a, [[OPEN]]); else if (a.type === 'jsx_attribute' && a.parts[0].text === 'src' && a.parts[1]?.type === 'jsx_expression') put(file, a, this.ways(file, a.parts[1].parts[0]));
      }
    }
  }
  /** Is `require` only called here, or asked for something that loads nothing? */
  #asked(n, key) { return key === 'call_expression.function' || (key === 'unary_expression.argument' && n.up.at('operator').text === 'typeof') || (key === 'member_expression.object' && (ASKS.has(n.up.at('property').text) || n.up.at('property').text === 'context')); }
  /** `const require = createRequire(...)`: what is loaded with it is seen where it is called. */
  #kept(it) { const call = it.up.type === 'call_expression' && it.field === 'function' ? outer(it.up) : null; return !!call && ((call.up.type === 'variable_declarator' && call.up.at('name').text === 'require') || (call.up.type === 'member_expression' && ASKS.has(call.up.at('property').text))); }
  /** An element `script` that a page is given while it runs: whatever the file puts under `src`. */
  #script(file, at, put) {
    const all = [...file.root.all()].filter((n) => n.type === 'assignment_expression' && n.at('left').type === 'member_expression' && n.at('left').at('property').text === 'src');
    if (!all.length) put(file, at, [[OPEN]]);
    for (const n of all) put(file, n, this.ways(file, n.at('right')));
  }
  /** What an address can be, as far as it is written: one list of parts for each way. */
  ways(file, e, open = new Set()) {
    const n = bare(e), all = (x) => this.ways(file, x, open), then = (a, b) => a.flatMap((x) => b.map((y) => [...x, ...y]));
    if (n.type === 'string') return [n.parts.map((k) => (k.type === 'string_fragment' ? k.text : OPEN))];
    if (n.type === 'template_string') return n.parts.reduce((l, k) => then(l, k.type === 'string_fragment' ? [[k.text]] : k.type === 'template_substitution' && k.parts.length === 1 ? all(k.parts[0]) : [[OPEN]]), [[]]);
    if (n.type === 'binary_expression') { const op = n.at('operator').text, [a, b] = [n.at('left'), n.at('right')]; return op === '+' ? then(all(a), all(b)) : op === '||' || op === '??' ? [...all(a), ...all(b)] : [[OPEN]]; }
    if (n.type === 'ternary_expression') return [...all(n.at('consequence')), ...all(n.at('alternative'))];
    if (n.type === 'identifier' && !open.has(n.text)) {
      const [d, more] = known(file, n), given = d && !more && !d.part ? handed(file, d) : null;
      if (given) return this.ways(file, given, new Set([...open, n.text]));
      if (d && !more && !d.part && d.node.type === 'variable_declarator' && d.node.up.has('const') && d.node.at('value')) return this.ways(file, d.node.at('value'), new Set([...open, n.text]));
    }
    return [[OPEN]];
  }
}

/** Can the file load or run something, or change how that is done, with what it takes from this module of Node? */
export function more(file, n) {
  const from = fragment(n).replace('node:', ''), names = taken(n);
  if (from === 'module') return !names || names.some((x) => !TELLS.has(x));
  // (a test file takes in the words for its tests; only `run` loads files)
  return from !== 'test' || (names ? names.includes('run') : [...file.root.all()].some((x) => !x.kids.length && x.text === 'run'));
}

/** The names that are taken from a module where its address stands: `import { a } from`, `const { a } = require()`, `require().a`. Null: all of it. */
function taken(n) {
  if (n.up.type === 'import_statement') {
    const l = [...n.up.all()].filter((x) => x.type === 'import_specifier');
    return l.length && !n.up.parts.some((c) => c.type === 'import_clause' && c.parts.some((x) => x.type !== 'named_imports')) ? l.map((x) => x.at('name').text) : null;
  }
  const call = outer(n.up.up), u = call.up;
  if (u.type === 'member_expression' && call.field === 'object') return [u.at('property').text];
  if (u.type !== 'variable_declarator' || u.at('name').type !== 'object_pattern') return null;
  const l = u.at('name').parts.map((p) => (p.type === 'pair_pattern' ? p.at('key') : p));
  return l.every((p) => p.type === 'property_identifier' || p.type === 'shorthand_property_identifier_pattern') ? l.map((p) => p.text) : null;
}

/** The declarations of a name; none where that is not worked out, and then it can be anything. */
function known(file, n) {
  try { return meaning(file, n, n.text, 'value'); } catch (e) { if (!(e instanceof Undecided)) throw e; }
  // (a `const` of a script is the only one of its name in all scripts of a page: a second one is an error of the language)
  const l = declarationsOf(file, n.text);
  return l.length === 1 && l[0].scope.type === 'program' && l[0].node.up?.has('const') ? l : [];
}

/** What a parameter is, of a function that is written right where it is called: `((at) => load(at))('./x')`. Null where that is not all it can be. */
function handed(file, d) {
  const f = d.scope, call = FUNCTIONS.has(f?.type) && f.at('parameters') ? outer(f) : null, i = call ? f.at('parameters').parts.indexOf(d.node) : -1, args = call?.up.type === 'call_expression' && call.field === 'function' ? call.up.at('arguments').parts : [];
  if (i < 0 || !args[i] || f.at('name') || args.slice(0, i + 1).some((a) => a.type === 'spread_element') || d.node.at('value') || d.node.at('pattern')?.type !== 'identifier') return null;
  // (not where it can be given another value, by its name or by `arguments`)
  const own = (n) => { for (const u of n.around()) if (FUNCTIONS.has(u.type) && u.type !== 'arrow_function') return u === f; return false; };
  return file.written(d.name, NAMES).some((n) => n.inside(f) && n.up !== d.node && put(file, n)) || file.written('arguments', NAMES).some(own) ? null : args[i];
}

/**
 * Can this address mean the file? An open part can hold `../` as well, so what stands before it keeps nobody in a folder: the end
 * of the address decides, which has to be the end of the file's path, whole or without its endings, or of its folder for an index.
 */
function leads(parts, path) {
  if (/^(https?:)?\/\/[^/]+\/|^(node|data):/.test(parts[0] || '')) return false;   // (another place than the project's files)
  const { dir, base } = posix.parse(`/${path}`), forms = [base];
  for (let i = base.lastIndexOf('.'); i > 0; i = base.lastIndexOf('.', i - 1)) forms.push(base.slice(0, i));
  const ends = forms.map((x) => `${dir}/${x}`);
  if (/^index\./.test(base)) ends.push(dir);
  const text = parts.slice(parts.lastIndexOf(OPEN) + 1).join('').replace(/\/$/, '').replace(/^\.\//, '/').replace(/[?#].*$/, '');
  if (parts.includes(OPEN)) return text.includes('/../') || text.includes('/./') || ends.some((x) => x.endsWith(text));
  return ends.some((x) => x.endsWith(`/${text.split('/').pop()}`));
}

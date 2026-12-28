// Calling functions, in every language: one protocol, and a small guest per language that speaks it.
//
// All that is decided is decided here in JavaScript, once: which inputs (calls.js), which sequences (play.js), what a
// difference is and how it is said. A guest is a program in the language of the code. It loads the code, watches what a
// function reads, gives it functions, calls it, and writes down what came back. It holds chance still, moves
// the clock on by the same each time it is read, lets nothing out to the network and nothing written outside the temp folder.
//
// The guest reads one JSON object per line. The first says where: { key, root, home, file, seed, clock, timeoutMs, most, marked?, ... } (`home` has
// the installed libraries, `marked` the files that are read with marks in them: { path: text }, or their places, marks.js). Then questions:
//   { path, method?, construct?, inputs: [text] }     call it (or make an object of it) with each input, twice on the same objects
//   { path, method?, ctor?, inner?, make?, shape, turns? }   watch it: what does it read of its arguments?
//   { path, fresh: 'module'|'instance'|'answer', make? }   a fresh copy of what is used in a sequence
//   { step: name, args }                             use one function of that copy
//   { probe: code, holds? }                          run a test somebody wrote
// With `watches` it also notes what the project's code hands to code that is not the project's, in `outward` of each answer and of `loaded`:
// [{ what: the function, or the class and the field that is set, with: [value], free?: nobody takes the answer, cut?: it is not all of it }].
//   { visits: [{ path, method? }], inputs: [{ path, name }] }   run tests of the project: how often do they come to these?
// `path` leads from the module to a function or class; `method` is one of an object of that class, made with `ctor`;
// `inner` is a function that a call with `make` gave out. An input may also be a call the project's own tests make:
// { $test: { path, name, call: which one } }, or with one plain value in the test
// another, { ..., turn: [which, value] }: then it is the first call that is given something else than before;
// its answer says what was `given`, and the plain `values` in the test.
//
// It answers in JSON lines, each on a line of its own behind the key it was given and a space. The code it calls does not get
// that key: what else comes that way, that code wrote, and the answer it stands before is not taken for a whole one.
// First { work } its temp folder (the JavaScript guest is given one); { load: error } or { stoodIn: [names] }? { loaded, left? }; then for question n
//   { call: n, input: i, ok, value | error | timeout, printed?, effects?: { calls, files, args, fails?, after?, goesOn? }, again?, lacks?, still? }   (still: it gave nothing back, and nothing is otherwise than it was)
//     (left: what others can see of the project's files and of what the whole program shares, by name; effects.world: what of it a call
//     changed; effects.beside: marks of what a file keeps to itself and of what was handed to a library that is not there; fails: errors nobody caught; after: the answer, when it is another one later; goesOn: 'timers' or 'time', what ended the wait for something it
//     began)
//   { call: n, input: 0, shape, arity, trace? }     { call: n, missing }
//   { call: n, input: 0, state } or { ..., step: { call, given, value | error | timeout, asked, state, idle? } }
//     (idle: it asked for nothing and changed nothing, not even what others cannot see)
//     (lacks: what its answers cannot have here, as a mark each: something the language itself refused, or a library that is not loaded.
//     Among `calls` and `asked`, { refused: what comes after it, in words } stands where the code was kept from something.)
//   { refused: the same words }     (said at once: a call that never ends says nothing afterwards)
//   { call: n, input: i, came: [how often] }     (a probe that fails: `within`, when it was the project's code that failed)
// and { done: n }. An answer, and `loaded`, also says which marks were passed on the way: `ran: [number]`. The places of the checkout and of the temp folder in it are made alike by the one who asks.
//
// A value comes back whole, as a list of its parts (value.js says how it reads). Nothing in it says where in memory a
// thing is: an object without a printed form of its own is written by its name and what it holds, an error without the
// lines it came through. What cannot be read, and what is larger than `most` says, is marked as unread; private fields, and
// the order of fields where that says nothing by itself, stand apart from the rest. An argument may also be { $f: name, a: [answers] }, a
// function that notes each call and answers in turn (the last answer for good; { $throw: 1 } fails, { $later: x } is
// awaited); { $o: fields } an object with fields where { } is a dictionary, { $is: class, $o } one of that class;
// { $t } a tuple, { $b } bytes, { $s } a set, { $m } a dictionary with other keys; { $u: 1 } nothing given.
//
// A shape is what the code read of a value: { t: marks (string, number, array, object, fields, function, ...), k: fields,
// e: element, r: answer, c: [[condition, value, yes or no]] }. A guest that can answer both ways where the code decides
// answers as `turns` say and gives the `trace` of its decisions: so each way through the code has a shape (ways.js).

import { PYTHON_CODE } from '../../../engine/reading/prompts.js';
import { spawn, spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { isBuiltin } from 'node:module';
import { tmpdir } from 'node:os';
import { basename, join, posix, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { typescriptPath } from './calls.js';
import { buildGo } from './guest-go.js';
import { buildJava, jdk, noJdk } from './guest-java.js';
import { php } from './guest-php.js';
import { scratch } from './scratch.js';
import { asideOf, nameAside, shortText, told } from './value.js';

// (new URL: infra/pack-closure.mjs sees them, so a package without these files is never published.)
const FILE = {
  ecma: fileURLToPath(new URL('./call-runner.cjs', import.meta.url)),
  python: fileURLToPath(new URL('./guest.py', import.meta.url)),
  ruby: fileURLToPath(new URL('./guest.rb', import.meta.url)),
  php: fileURLToPath(new URL('./guest.php', import.meta.url)),
};

/** The repo's workspace packages: name -> dir (npm/yarn `workspaces`, simple `dir/*` globs). */
export function workspacesOf(root) {
  const out = {};
  let pkg;
  try { pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')); } catch { return out; }
  const globs = Array.isArray(pkg.workspaces) ? pkg.workspaces : pkg.workspaces?.packages ?? [];
  const dirs = [];
  for (const g of globs) {
    if (typeof g !== 'string' || g.startsWith('!')) continue;
    if (g.endsWith('/*')) {
      const parent = join(root, g.slice(0, -2));
      try { for (const d of readdirSync(parent)) dirs.push(join(parent, d)); } catch { /* none */ }
    } else if (!g.includes('*')) dirs.push(join(root, g));
  }
  for (const d of dirs) {
    try { const p = JSON.parse(readFileSync(join(d, 'package.json'), 'utf8')); if (p.name) out[p.name] = d; } catch { /* not a package */ }
  }
  return out;
}

const answers = (command, args) => spawnSync(command, args, { windowsHide: true }).status === 0;

/** Every folder of a project that Python files are imported from: the ones above its packages. */
function pythonRoots(root) {
  const files = new Set((spawnSync('git', ['ls-files', '*.py'], { cwd: root, encoding: 'utf8', windowsHide: true, maxBuffer: 64 * 1024 * 1024 }).stdout ?? '').split('\n').filter(Boolean)), out = new Set();
  for (const f of files) { let d = posix.dirname(f); while (d !== '.' && files.has(`${d}/__init__.py`)) d = posix.dirname(d); out.add(d); }
  return [...out].filter((d) => d !== '.').sort((x, y) => x.split('/').length - y.split('/').length);
}

/** Which file of a project has which PHP class. */
function phpClasses(root) {
  const out = {};
  for (const f of (spawnSync('git', ['ls-files', '*.php'], { cwd: root, encoding: 'utf8', windowsHide: true, maxBuffer: 64 * 1024 * 1024 }).stdout ?? '').split('\n').filter(Boolean)) {
    let text;
    try { text = readFileSync(join(root, f), 'utf8'); } catch { continue; }
    const ns = /^\s*(?:<\?php\s+)?namespace\s+([\w\\]+)\s*[;{]/m.exec(text)?.[1];
    for (const m of text.matchAll(/^\s*(?:(?:abstract|final|readonly)\s+)*(?:class|interface|trait|enum)\s+(\w+)/gm)) out[ns ? `${ns}\\${m[1]}` : m[1]] ??= f;
  }
  return out;
}

/** The folders Ruby files are loaded from, by its two conventions: `lib`, and each folder in an `app`. */
function rubyRoots(root) {
  const files = (spawnSync('git', ['ls-files', '*.rb'], { cwd: root, encoding: 'utf8', windowsHide: true, maxBuffer: 64 * 1024 * 1024 }).stdout ?? '').split('\n').filter(Boolean);
  return [...new Set(files.map((f) => /^(?:.*?\/)?(?:lib|app\/[^/]+)(?=\/)/.exec(f)?.[0]).filter(Boolean))];
}
/** Ruby. (Without the project's libraries: whoever asks where they are runs its Gemfile, which is a program too.) */
const ruby = () => (answers('ruby', ['-e', 'exit RUBY_VERSION >= "3.0"']) ? 'ruby' : null);

/** The folders of a project that are virtual environments of Python: { own: made here, came: with the project's files, so its Python could be any program }. */
const environments = (root) => once(`environments ${root}`, () => {
  let all = [];
  try { all = readdirSync(root, { withFileTypes: true }).filter((d) => d.isDirectory() && existsSync(join(root, d.name, 'pyvenv.cfg'))).map((d) => d.name); } catch { /* none */ }
  const came = all.filter((d) => spawnSync('git', ['ls-files', '--', `${d}/pyvenv.cfg`], { cwd: root, encoding: 'utf8', windowsHide: true }).stdout);
  return { own: all.filter((d) => !came.includes(d)), came };
});
/** What is to be said when another Python was taken than the project brings, or null. */
export const otherPython = (root) => { const { came } = environments(root), at = toolsOf('python', root); return came.length && at ? `${came.join(', ')} came with the project's files, so the Python in it is not started: ${at} was taken instead` : null; };

/** The Python of the project: its own virtual environment, the one that is active, or the system's. */
function python(root) {
  const inside = (dir) => [join(dir, 'Scripts', 'python.exe'), join(dir, 'bin', 'python')].find(existsSync), { own } = environments(root);
  const found = [...own.map((d) => join(root, d)), process.env.VIRTUAL_ENV].filter(Boolean).map(inside).find(Boolean);
  if (found) return found;
  return ['python3', 'python'].find((c) => { const r = spawnSync(c, ['-c', 'import sys; print(sys.version_info >= (3, 8))'], { encoding: 'utf8', windowsHide: true }); return r.status === 0 && /True/.test(r.stdout); }) ?? null;
}

/**
 * What Node holds back for a whole process, whatever way the code in it takes: it writes in one folder and starts no program, no
 * thread and no library in machine code. Its database writes where it likes, so called code does not get it. Null: this Node
 * cannot hold that back.
 */
const HOLDS = (() => {
  const has = (f) => process.allowedNodeEnvironmentFlags.has(f), on = ['--permission', '--experimental-permission'].find(has), db = has('--no-experimental-sqlite');
  return on && (db || !isBuiltin('node:sqlite')) ? [on, '--no-warnings', ...(db ? ['--no-experimental-sqlite'] : [])] : null;
})();

/**
 * It reads what lies on this computer. In Windows a name can also lead to another computer (`\\name\share`), or to another program
 * that listens at it (`\\.\pipe\name`): so there the drives are named, each as it can be written, and where the project itself lies.
 */
const reads = (...places) => (process.platform !== 'win32' ? ['*'] : [...once('drives', () => Array.from({ length: 26 }, (_, i) => String.fromCharCode(65 + i)).filter((d) => existsSync(`${d}:\\`)).flatMap((d) => [`${d}:\\`, `${d.toLowerCase()}:\\`])), ...places.filter((p) => p?.startsWith('\\\\'))]).map((p) => `--allow-fs-read=${p}`);

/** Does it hold? Asked of this Node itself, once, as some versions let a file be changed by its number, or a link be made to anywhere. */
const holds = () => once('holds', () => {
  if (!HOLDS) return false;
  const at = scratch('holds'), own = join(at, 'own'), file = join(at, 'file');
  mkdirSync(own); writeFileSync(file, '');
  const tries = 'const fs = require("node:fs"); let through = 0; for (const f of [() => fs.futimesSync(fs.openSync(process.argv[1], "r"), 1, 1), () => fs.symlinkSync("x", "l"), () => fs.writeFileSync(process.argv[1], "x")]) try { f(); through++; } catch {} process.stdout.write(`through ${through}`);';
  return spawnSync(process.execPath, [...HOLDS, ...reads(), `--allow-fs-write=${own}`, '-e', tries, file], { cwd: own, encoding: 'utf8', windowsHide: true, env: { ...process.env, NODE_OPTIONS: '' } }).stdout === 'through 0';
});

/** Where Go goes down to the system in one place (guest-go.js). */
const goHeld = process.platform === 'linux' && ['x64', 'arm64'].includes(process.arch);

/**
 * How each guest is started: `find` its tools (`home` is the checkout whose environment is used: the base's side borrows
 * head's), then `start` gives the command, built first where the language is compiled. `flags`: arguments of the command for the
 * n-th try, `own`: it is held in a folder that is made for it (all that are called are), `inside`: and is there from the start.
 * `env`: also takes away what would have the language start something of its own first.
 * `rests`: why nothing in the language is called yet. The inputs of a call are chosen by nobody, so it could do harm: a language is
 * called only where one place in it is asked before a file is changed, a program started and a connection opened.
 */
const GUESTS = {
  ecma: { find: () => (holds() ? process.execPath : null), start: (node) => [node, [FILE.ecma]], flags: (n, dir, root, home) => [...HOLDS, ...reads(root, home), `--allow-fs-write=${dir}`, `--diagnostic-dir=${dir}`], own: true, missing: `Node ${process.versions.node} cannot keep called code from writing to other folders (a newer one can)`, env: { NODE_OPTIONS: '', NODE_ENV: 'test' }, facts: (root) => ({ ts: typescriptPath(), workspaces: workspacesOf(root) }) },
  python: { find: python, own: true, start: (at) => [at, ['-S', '-W', 'ignore', FILE.python]], env: { PYTHONPATH: '', PYTHONSTARTUP: '', PYTHONIOENCODING: 'utf-8', PYTHONUTF8: '1' }, facts: (root) => ({ roots: pythonRoots(root) }), missing: 'Python 3.8 or later is not installed' },
  go: { find: () => (goHeld && answers('go', ['version']) ? 'go' : null), own: true, start: async (_, root, file, home, marked, watches) => [await buildGo(root, file, marked, watches), []], built: 'folder', env: { GODEBUG: 'randautoseed=0,randseednop=0,netdns=go' }, tried: (n) => ({ GOMAXPROCS: String(n) }), missing: goHeld ? 'Go is not installed' : 'Go code is called on Linux only, as nowhere else it can be kept from changing files, starting programs and connecting to others: run this there too, for example where your tests run' },
  // (Ruby has no such place.)
  ruby: { rests: 'Ruby cannot be kept from writing files, so it is not called here yet', find: ruby, start: (at) => [at, ['-W0', '--disable=did_you_mean,error_highlight', FILE.ruby]], facts: (root) => ({ roots: rubyRoots(root) }), missing: 'Ruby 3.0 or later is not installed' },
  php: { find: () => phpHere().args && 'php', own: true, start: (at) => [at, [...phpHere().args, FILE.php]], facts: (root) => ({ files: phpClasses(root), off: phpHere().off }), missing: () => phpHere().missing },
  // (In the first try all objects have the same number for their place in memory, else each another one: the order of a set hangs on it.)
  java: { find: jdk, own: true, inside: true, flags: (n, dir) => [`-Djava.io.tmpdir=${join(dir, 'tmp')}`, '-XX:+IgnoreUnrecognizedVMOptions', '-XX:+UnlockExperimentalVMOptions', `-XX:hashCode=${n ? 0 : 2}`, ...(n ? [`-Djava.util.concurrent.ForkJoinPool.common.parallelism=${n}`] : [])], env: { JAVA_TOOL_OPTIONS: undefined, JDK_JAVA_OPTIONS: undefined, _JAVA_OPTIONS: undefined }, start: (_, root, file, home, marked) => buildJava(root, home, file, marked), built: 'file', missing: noJdk },
};
export const SPOKEN = Object.keys(GUESTS);
/**
 * A test somebody writes for a guest to run (`probe`), said to the one who writes it. The answer is what it returns; what
 * must be true of that is asked in JavaScript, whatever the language (prove.js). Those not named here run none yet.
 */
export const TEST_IS = {
  ecma: 'the BODY of an async JavaScript function with three arguments: load(path) requires a file of the repo (path from the repo root, as in the list above), tmp is an empty temporary folder, require loads the repo\'s dependencies',
  python: `for a Python file ${PYTHON_CODE}`,
};

/** Languages whose guest has not yet shown on enough real changes how much it finds: the product says so (run-calls.js). */
export const EARLY = { python: 'Python', go: 'Go', java: 'Java', ruby: 'Ruby', php: 'PHP' };

/** Languages whose guest can run the project's own tests. */
export const TESTED = new Set(['python']);
/** Languages whose guest reads a shape from the types. */
export const TYPED = new Set(['go', 'java', 'php']);

const kept = new Map();
const once = (key, make) => { if (!kept.has(key)) kept.set(key, make()); return kept.get(key); };
/** What was found out about the project is found out anew: it may have changed. */
export const forget = () => kept.clear();
const phpHere = () => once('php', php);
/** The tools of a language in a project: the command, or null. */
export const toolsOf = (lang, home) => once(`tools ${lang} ${home}`, () => (GUESTS[lang].rests ? null : GUESTS[lang].find(home)));
const factsOf = (lang, root) => once(`facts ${lang} ${root}`, () => GUESTS[lang].facts?.(root));
/** The command of a guest: one for all files, or one built for a file or its folder. */
const commandOf = (lang, home, root, file, marked, watches) => { const G = GUESTS[lang]; return once(`command ${lang} ${G.built ? `${root} ${G.built === 'file' ? file : posix.dirname(file)} ${!!marked} ${!!watches}` : home}`, async () => G.start(toolsOf(lang, home), root, file, home, marked, watches)); };
/** Why code in a language cannot be called here, or null. */
export const unable = (lang, home) => {
  const { rests, missing } = GUESTS[lang];
  return toolsOf(lang, home) ? null : rests ?? (typeof missing === 'function' ? missing() : missing);
};

// What a guest writes down of one value, or of all that was printed, or of all files of a call. Said where it is not enough.
const MOST = { parts: 1_000_000, letters: 32_000_000 };
// Letters of what was printed, or of one file, that are kept to be shown.
const SHOWN = 6000;
// Letters of what a guest complained of before it stopped, that are told.
const COMPLAINT = 2000;

/** A path as it can stand in a line of JSON: as it is, with the other slashes, and quoted once more. */
const written = (p) => { const one = JSON.stringify(p).slice(1, -1); return [JSON.stringify(one).slice(1, -1), one, p.split(sep).join('/')]; };
/** What the project's code handed to code of others (`watches`), as text: { what, with, free?: nobody takes the answer, cut?: more than was looked at }. */
const shortNote = ({ what, with: given, free, cut }) => {
  const all = given.map((x) => (x?.$all ? [told(x), asideOf(x)] : [x, []])), text = JSON.stringify(all.map(([x]) => x));
  return { what, with: shortText(text, 400), ...(all.some(([, x]) => x.length) ? { aside: all.map(([, x]) => x) } : {}), ...(free ? { free } : {}), ...(cut || text.includes('{"$":"more","why":') ? { cut: true } : {}) };
};
const real = (p) => { try { return realpathSync.native(p); } catch { return p; } };
const placesOf = (work, root, ...more) => [[work, '<tmp>'], ...more, [root, '<root>'], [tmpdir(), '<the temp folder>']].flatMap(([p, as]) => [...new Set([p, real(p)])].flatMap(written).map((x) => [x, as]));
/**
 * An answer of a guest as it is kept (value.js): short enough to be told, with `unread`, the names of what in it nobody can
 * read, and `aside`, a mark for each kind of thing in it that is not for others to see.
 */
export function tidy({ outward, ...row }) {
  const unread = new Set(), aside = {};
  const keep = (x, k) => {
    if (k === 'outward' || x === null || typeof x !== 'object') return x;
    if (Array.isArray(x)) return x.map(keep);
    if (Array.isArray(x.$all)) { for (const [kind, mark] of asideOf(x, unread)) (aside[kind] ??= []).push(mark); return told(x, unread); }
    const { unread: not, ...said } = x;
    if (not === true && typeof x.$ === 'string') unread.add(x.why ?? x.$); else if ('unread' in x) said.unread = not;
    return nameAside(x, Object.fromEntries(Object.entries(said).map(([k, y]) => [k, keep(y, k)])));
  };
  // (What it was kept from is not among what it asked: `until` says how much it had asked by then.)
  const before = (r, all) => { const at = all.findIndex((x) => x.refused); if (at >= 0) r.until = at; return all.filter((x) => !x.refused); };
  const texts = (r) => {
    if (r.effects?.calls) { r.effects.calls = before(r, r.effects.calls); if (!r.effects.calls.length) delete r.effects.calls; }
    if (typeof r.printed === 'string') r.printed = shortText(r.printed, SHOWN);
    for (const [f, x] of Object.entries(r.effects?.files ?? {})) r.effects.files[f] = typeof x === 'string' ? shortText(x, SHOWN) : x.v ? { ...x, v: shortText(x.v, SHOWN) } : x;
    if (r.again) { texts(r.again); if (r.again.outward) r.again.outward = r.again.outward.map(shortNote); }
    return r;
  };
  const kept = texts(keep(row));
  if (kept.step?.asked) kept.step.asked = before(kept.step, kept.step.asked);
  // (Where the time ended the wait, how far it had come is chance.)
  if (kept.step?.goesOn === 'time') { delete kept.step.goesOn; unread.add('what still goes on after a call'); }
  return { ...kept, ...(outward ? { outward: outward.map(shortNote) } : {}), ...(unread.size ? { unread: [...unread] } : {}), ...(Object.keys(aside).length ? { aside } : {}) };
}

// A call has 3 s of the guest, which cannot stop code that never waits. When nothing is heard of a call for so long, it is not waited for any longer.
const SILENT = 10;
/** (Rounded down: "longer than" is true of it.) */
const inSeconds = (ms) => (ms < 1000 ? Math.floor(ms / 10) / 100 : Math.floor(ms / 1000));
// Where the other version has loaded a file, this one has ten times as long, and at least 30 s.
const LOADING = 30;
/** Something came where the answers come, and the guest did not send it. */
const STRANGE = { $: 'more', why: 'what the code wrote where the answers go', unread: true };

/** Where the time went, by what was asked (only kept when WRKR_DEBUG is set). */
export const spent = {};

/**
 * What chance is made from in a guest. Another one shows what of an answer is chance; where two things can come out, every
 * second try shows nothing, so there are several. All else that no version decides is another one in each try as well: the
 * time it begins (month, day of the week, hour, minute, second), how fast its clock goes, and how many threads share the work.
 */
export const SEEDS = [0x2f6b3a1d, 0x51c8e97b, 0x1b873593, 0x64e6546b, 0x3c6ef372, 0x5be0cd19, 0x428a2f98, 0x71374491];
// Milliseconds from the start of one try to that of the next: 47 days, 5 hours, 13 minutes and 7.123 seconds.
const APART = ((47 * 24 + 5) * 60 + 13) * 60_000 + 7_123;
/** The clock of a guest: when it begins (`at`, in ms), and by how much it moves on each time it is read (`step`, in microseconds), so that
 * what waits for a time gets there. Less than a millisecond: a time that is counted in those does not hang on how often it was asked for. */
const clockOf = (n) => ({ at: Date.UTC(2025, 0, 15, 12) + n * APART, step: [100, 10, 300, 30][n % 4] });

/**
 * A guest at work, once it is started. `ask(question, ms)` resolves to its lines, or to null once it has stopped; it is
 * stopped when it takes longer than `limitMs` in all, or `ms` for this one question. `about` is what there is to say of
 * it: { load, stoodIn, killed, spoke, ended (with what), ran (while it was loaded) }. `loads` is shared by the two versions: file -> tells how long the first took to load it.
 */
export async function open({ lang = 'ecma', root, home = root, file, marked, watches = false, seed = SEEDS[0], loads = new Map(), timeoutMs = 3000, limitMs = 150_000, noted, most = MOST }) {
  let command, args;
  // (Code that does not build is code that does not load.)
  try { [command, args] = await commandOf(lang, home, root, file, marked, watches); } catch (e) { return { ask: async () => null, count: () => 0, lines: () => [], over: () => true, about: { load: { name: 'Error', message: e.message }, stoodIn: [], killed: false, spoke: true, ran: [], held: [], notes: [], left: {}, outward: null }, end: async () => {} }; }
  // Its own folder: `work`, where the calls are made, and what it gets as the system's temp folder.
  const G = GUESTS[lang], n = Math.max(0, SEEDS.indexOf(seed)), own = G.own ? real(mkdtempSync(join(tmpdir(), 'wrkr-calls-'))) : null, key = randomBytes(16).toString('hex');
  if (own) for (const d of ['work', 'tmp']) mkdirSync(join(own, d));
  const child = spawn(command, [...G.flags?.(n, own, root, home) ?? [], ...args], { cwd: G.inside ? join(own, 'work') : root, windowsHide: true, stdio: 'pipe', env: { ...process.env, TZ: 'UTC', LANG: 'C', LC_ALL: 'C', FORCE_COLOR: '0', NO_COLOR: '1', PYTHONHASHSEED: String(seed), ...G.env, ...(n && G.tried ? G.tried(n) : {}), ...(own ? { TMPDIR: join(own, 'tmp'), TEMP: join(own, 'tmp'), TMP: join(own, 'tmp') } : {}) } });
  let since = Date.now(), heard = since;
  const took = (what) => { if (!process.env.WRKR_DEBUG) return; const now = Date.now(), s = spent[what] ??= { n: 0, ms: 0, worst: 0 }; s.n++; s.ms += now - since; s.worst = Math.max(s.worst, now - since); since = now; };
  const about = { load: null, stoodIn: [], killed: false, spoke: false, ended: null, ran: [], held: [], notes: [], left: {}, outward: null };
  const asked = [];
  let work = own && join(own, 'work'), rest = [], done = null, over = false, places = own ? placesOf(work, root, [join(own, 'tmp'), '<the temp folder>'], [own, '<the folder of the temp folder>']) : [], strange = false;
  const stop = () => { about.killed = true; about.waited = Date.now() - heard; try { child.kill('SIGKILL'); } catch { /* gone */ } };
  const timer = setTimeout(stop, limitMs), begun = Date.now();
  let ready = false, silent = null, loading = null, refused = [];
  /** What a call that did not end was kept from: it may have hung on that. */
  const keptFrom = () => { const all = [...new Set(refused.splice(0))]; return all.length ? { until: 0, lacks: all.map((why) => ({ $: 'more', why })), unread: all } : {}; };
  if (!loads.has(file)) { let first; loads.set(file, Object.assign(new Promise((res) => { first = res; }), { first })); }
  loads.get(file).then((took) => { if (!ready && !over) loading = setTimeout(stop, Math.max(LOADING * 1000, 10 * took)); });
  /** The question that is being answered has so long until its next line. */
  const listen = () => { clearTimeout(silent); if (ready && asked.find((a) => !a.over)?.kind === 'inputs') silent = setTimeout(stop, SILENT * 1000); };
  const hear = (line) => {
    if (!line.trim()) return;
    if (!line.startsWith(`${key} `)) { strange = true; return; }
    line = line.slice(key.length + 1);
    const ms = Date.now() - heard;
    heard += ms;
    let r;
    if (!work) { try { r = JSON.parse(line); } catch { strange = true; return; } if (r.work) { work = r.work; places = placesOf(work, root); return; } }
    for (const [place, as] of places) if (line.includes(place)) line = line.replaceAll(place, as);
    try { r = JSON.parse(line); } catch { strange = true; return; }
    about.spoke = true;
    if (r.held) about.held = r.held;
    if (r.refused) refused.push(r.refused);
    if (r.load) about.load = tidy(r.load);
    else if (r.stoodIn) about.stoodIn = r.stoodIn;
    else if (r.loaded) { took('start'); refused = []; about.ran = r.ran ?? []; about.notes = r.notes ?? []; about.outward = r.outward ? r.outward.map(shortNote) : null; about.left = Object.fromEntries(Object.entries(r.left ?? {}).map(([k, x]) => [k, tidy({ x }).x])); strange = false; ready = true; clearTimeout(loading); loads.get(file).first(Date.now() - begun); }
    else if (Number.isInteger(r.done)) { took(asked[r.done].kind); asked[r.done].over = true; asked[r.done].answer(asked[r.done].lines); }
    else if (Number.isInteger(r.call)) { const { call, ...said } = r, from = keptFrom(), stopped = [said, said.again, said.step].find((x) => x?.timeout); if (stopped) Object.assign(stopped, from); asked[call]?.lines.push({ ...tidy(strange ? { ...said, disturbed: true, lacks: [...said.lacks ?? [], STRANGE] } : said), took: inSeconds(ms) }); strange = false; }
    listen();
  };
  child.stdout.setEncoding('utf8');
  // What it complains of. Only the end is kept: it says why a guest stopped that never spoke.
  let complaint = '';
  child.stderr.setEncoding('utf8').on('data', (c) => { complaint = (complaint + c).slice(-COMPLAINT); if (process.env.WRKR_DEBUG) process.stderr.write(c); });
  // (A long line comes in many pieces: they are put together once, when it is over.)
  child.stdout.on('data', (c) => { const ends = c.split('\n'); rest.push(ends.shift()); for (const next of ends) { hear(rest.join('')); rest = [next]; } });
  const closed = new Promise((res) => { done = res; });
  child.on('error', (e) => { complaint = e.message; });
  child.on('close', (code, signal) => {
    clearTimeout(timer);
    clearTimeout(silent);
    clearTimeout(loading);
    about.ended = code ?? signal;
    if (process.env.WRKR_DEBUG && (code || signal)) console.error(`guest for ${file} ended with ${code ?? signal}`);
    hear(rest.join(''));
    if (!ready) about.held.push(...[...complaint.matchAll(/^wrkr kept it from: (.+)$/gm)].map(([, what]) => what));   // (guest-go.js)
    // A guest that wrote nothing at all failed before loading anything: say so, never "same answers".
    if (about.killed && !ready) about.load = { name: 'Error', message: `it was not loaded in ${Math.floor((Date.now() - begun) / 1000)} s, and not waited for any longer`, limit: true };
    else if (!about.spoke) about.load = { name: 'Error', message: `the program that calls it ended with ${about.ended ?? 'an error'} before it loaded anything${complaint.trim() ? `: ${complaint.trim()}` : ', and did not say why'}` };
    // (Its temp folder, also when the limit stopped it before it could remove it.)
    const folder = own ?? work;
    if (folder && basename(folder).startsWith('wrkr-calls-')) { try { rmSync(folder, { recursive: true, force: true }); } catch { /* best effort */ } }
    over = true;
    for (const a of asked) a.answer(null);
    done();
  });
  child.stdin.on('error', () => {});
  child.stdin.write(`${JSON.stringify({ key, ...(own ? { work } : {}), root, home, file, seed, clock: clockOf(n), timeoutMs, most, marked, watches, noted, ...factsOf(lang, root) })}\n`);
  return {
    ask: (question, ms) => new Promise((said) => {
      const own = ms && setTimeout(stop, ms), answer = (x) => { clearTimeout(own); said(x); };
      if (over) { answer(null); return; } asked.push({ lines: [], answer, kind: question.probe ? 'probe' : question.step ? 'step' : question.fresh ? 'fresh' : question.shape ? 'watch' : question.seconds ? 'tests' : question.visits ? 'visits of tests' : question.inputs?.some((x) => x.includes('"$test"')) ? 'inputs with tests' : 'inputs' }); child.stdin.write(`${JSON.stringify(question)}\n`);
      listen();
    }),
    about,
    seconds: timeoutMs / 1000,
    count: () => asked.length,
    lines: (n) => asked[n]?.lines ?? [],
    keptFrom,
    over: (n) => !!asked[n]?.over,
    end: () => { child.stdin.end(); return closed; },
  };
}

/** One question asked of a guest: { load, stoodIn, missing, results: [one per input] }. */
async function answered(guest, call, ms) {
  const n = guest.count(), said = await guest.ask(call, ms), results = [], told = (r) => (r?.timeout === true ? { ...r, timeout: guest.seconds * (call.probe ? 3 : 1) } : r);
  let missing = false;
  for (const { input, missing: gone, ...rest } of said ?? guest.lines(n)) if (gone) missing = true; else results[input] = { ...told(rest), ...(rest.again ? { again: told(rest.again) } : {}) };
  // One that did not come to its end was in the call after the last one it reported: stuck in it when it was stopped for
  // taking too long, else ended by it.
  if (!said && !guest.about.load && !missing && (n === 0 || guest.over(n - 1))) {
    const at = Array.from({ length: call.inputs?.length ?? 1 }).findIndex((_, i) => !results[i]);
    if (at >= 0 && !call.visits && !call.inputs?.[at]?.includes('"$test"')) results[at] = { ...(guest.about.killed ? { timeout: inSeconds(guest.about.waited) } : { ok: false, error: { name: 'Error', message: `the program ended with ${guest.about.ended}` } }), ...guest.keptFrom() };
  }
  return { load: guest.about.load, held: guest.about.held, notes: guest.about.notes, left: guest.about.left, stoodIn: guest.about.stoodIn, missing, results };
}

/** Ask one side all of these questions, of a guest of their own. Resolves to { load, held (what the loading was kept from), notes (what else there is to say of it), left (what the world is after it), outward (what it handed to others while it was loaded), ran (then), missing, results: [[result per input] per call], stoodIn }. */
export async function runSide({ calls, ...where }) {
  const guest = await open(where), all = calls.map((c) => answered(guest, c));
  await guest.end();
  const said = await Promise.all(all);
  return { load: guest.about.load, held: guest.about.held, notes: guest.about.notes, left: guest.about.left, outward: guest.about.outward, ran: guest.about.ran, stoodIn: guest.about.stoodIn, missing: new Set(said.flatMap((r, n) => (r.missing ? [n] : []))), results: said.map((r) => r.results) };
}

// What is written down of one value in the calls of a test: a test makes many of them. Said where it is not enough.
const MOST_OF_TESTS = { parts: 20_000, letters: 1_000_000 };
/**
 * The project's tests, run once by a guest of their own (suite.js). noted: { path: [functions] }. Resolves to { none: why not }, or { calls: [what each of these was given and gave: { test, of: [path, name],
 * nth, named, ok, value, error, effects }], ran: what ran while the tests were loaded, tests: [{ name, outcome, came: [[path, name, times]], unfinished }], suite: how it went, stopped: why it did not come to its end, or null }.
 */
export async function runTests({ question, ...where }) {
  const guest = await open({ ...where, most: MOST_OF_TESTS }), said = await guest.ask(question) ?? guest.lines(0);
  await guest.end();
  const { suite } = said.find((x) => x.suite) ?? {}, { load, killed, ended } = guest.about, tests = said.filter((x) => x.ended).map(({ ended: name, ...x }) => ({ name, ...x }));
  const none = load ? load.message : suite?.none ?? (suite && !suite.ran && !suite.late ? suite.broken.length ? `none of its tests could be loaded (${suite.broken[0].join(': ')})` : suite.code === 5 ? 'pytest finds none' : suite.said?.trim().split('\n').at(-1) || 'none of them began' : null);
  const at = said.filter((x) => x.begun), hung = at.length > tests.length ? ` in ${at.at(-1).begun}` : '';
  return none ? { none } : { calls: said.filter((x) => x.of), ran: at[0]?.ran ?? [], tests, suite: suite ?? { all: tests.length, ran: tests.length, late: 0, broken: [] }, stopped: suite ? null : killed ? `the time was over${hung}` : `the program ended with ${ended}${hung}` };
}

/**
 * A guest that is kept for one question after another, as starting it and loading the project takes longer than most
 * calls. One that a question stops is replaced for the next. A JavaScript guest is new for each question, unless the
 * questions belong together (`stays`): the code it calls runs on after it has answered (timers, promises), into the next one.
 */
export function keep({ stays = false, ...where }) {
  let guest = null, last = Promise.resolve();
  const one = async (call, ms) => {
    if ((where.lang ?? 'ecma') === 'ecma' && !stays) { const { results, missing, ...rest } = await runSide({ ...where, calls: [call], ...(ms ? { limitMs: ms } : {}) }); return { ...rest, missing: missing.has(0), results: results[0] }; }
    guest ??= await open({ ...where, limitMs: 2 ** 31 - 1 });
    const said = await answered(guest, call, ms ?? 150_000);
    if (!guest.over(guest.count() - 1)) { await guest.end(); if (!said.load) guest = null; }
    return said;
  };
  return {
    ask: (call, ms) => { const mine = last.then(() => one(call, ms)); last = mine.catch(() => {}); return mine; },
    /** The next question finds everything as it is after the loading. */
    renew: async () => { await last; await guest?.end(); guest = null; },
    end: async () => { await last; await guest?.end(); },
  };
}

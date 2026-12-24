// Calling functions, in every language: one protocol, and a small guest per language that speaks it.
//
// All that is decided is decided here in JavaScript, once: which inputs (calls.js), which sequences (play.js), what a
// difference is and how it is said. A guest is a program in the language of the code. It loads the code, watches what a
// function reads, gives it functions, calls it, and writes down what came back. It holds the clock and chance still,
// lets nothing out to the network and nothing written outside the temp folder.
//
// The guest reads one JSON object per line. The first says where: { root, home, file, timeoutMs, ... } (`home` has the
// installed libraries). Then questions:
//   { path, method?, inputs: [text] }                call it with each input, twice on the same objects
//   { path, method?, ctor?, inner?, make?, shape, turns? }   watch it: what does it read of its arguments?
//   { path, fresh: 'module'|'instance'|'answer', make? }   a fresh copy of what is used in a sequence
//   { step: name, args }                             use one function of that copy
//   { probe: code, holds? }                          run a test somebody wrote
//   { visits: [{ path, method? }], inputs: [{ path, name }] }   run tests of the project: how often do they come to these?
// `path` leads from the module to a function or class; `method` is one of an object of that class, made with `ctor`;
// `inner` is a function that a call with `make` gave out. An input may also be a call the project's own tests make:
// { $test: { path, name, call: which one } }, or with one plain value in the test
// another, { ..., turn: [which, value] }: then it is the first call that is given something else than before;
// its answer says what was `given`, and the plain `values` in the test.
//
// It answers in JSON lines: { work } its temp folder; { load: error } or { stoodIn: [names] }? { loaded }; then for question n
//   { call: n, input: i, ok, value | error | timeout, printed?, effects?: { calls, files, args }, again? }
//   { call: n, input: 0, shape, arity, trace? }     { call: n, missing }
//   { call: n, input: 0, state } or { ..., step: { call, given, value | error | timeout, asked, state, idle? } }
//     (idle: it asked for nothing and changed nothing, not even what others cannot see)
//   { call: n, input: i, came: [how often] }     (a probe that fails: `within`, when it was the project's code that failed)
// and { done: n }. Places, addresses and traces in it are made alike by the one who asks.
//
// Values are JSON; what JSON has no word for is { $: kind, v }. An argument may also be { $f: name, a: [answers] }, a
// function that notes each call and answers in turn (the last answer for good; { $throw: 1 } fails, { $later: x } is
// awaited); { $o: fields } an object with fields where { } is a dictionary, { $is: class, $o } one of that class;
// { $t } a tuple, { $b } bytes, { $s } a set, { $m } a dictionary with other keys; { $u: 1 } nothing given.
//
// A shape is what the code read of a value: { t: marks (string, number, array, object, fields, function, ...), k: fields,
// e: element, r: answer, c: [[condition, value, yes or no]] }. A guest that can answer both ways where the code decides
// answers as `turns` say and gives the `trace` of its decisions: so each way through the code has a shape (ways.js).

import { PYTHON_CODE } from '../../../engine/reading/prompts.js';
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, readFileSync, readdirSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join, posix, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { typescriptPath } from './calls.js';
import { buildGo } from './guest-go.js';
import { buildJava, jdk } from './guest-java.js';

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
/** Ruby, with the project's own libraries when they are installed. */
const ruby = (home) => (!answers('ruby', ['-e', 'exit RUBY_VERSION >= "2.7"']) ? null : existsSync(join(home, 'Gemfile')) && spawnSync('bundle', ['check'], { cwd: home, windowsHide: true }).status === 0 ? ['bundle', 'exec', 'ruby'] : ['ruby']);

/** The Python of the project: its own virtual environment, the one that is active, or the system's. */
function python(root) {
  const inside = (dir) => [join(dir, 'Scripts', 'python.exe'), join(dir, 'bin', 'python')].find(existsSync);
  let own = [];
  try { own = readdirSync(root, { withFileTypes: true }).filter((d) => d.isDirectory() && existsSync(join(root, d.name, 'pyvenv.cfg'))).map((d) => join(root, d.name)); } catch { /* none */ }
  const found = [...own, process.env.VIRTUAL_ENV].filter(Boolean).map(inside).find(Boolean);
  if (found) return found;
  return ['python3', 'python'].find((c) => { const r = spawnSync(c, ['-c', 'import sys; print(sys.version_info >= (3, 8))'], { encoding: 'utf8', windowsHide: true }); return r.status === 0 && /True/.test(r.stdout); }) ?? null;
}

/**
 * How each guest is started: `find` its tools (`home` is the checkout whose environment is used: the base's side borrows
 * head's), then `start` gives the command, built first where the language is compiled.
 */
const GUESTS = {
  ecma: { find: () => process.execPath, start: (node) => [node, [FILE.ecma]], env: { NODE_OPTIONS: '', NODE_ENV: 'test' }, facts: (root) => ({ ts: typescriptPath(), workspaces: workspacesOf(root) }) },
  python: { find: python, start: (at) => [at, ['-W', 'ignore', FILE.python]], env: { PYTHONHASHSEED: '0', PYTHONPATH: '', PYTHONSTARTUP: '', PYTHONIOENCODING: 'utf-8', PYTHONUTF8: '1' }, facts: (root) => ({ roots: pythonRoots(root) }), missing: 'Python 3.8 or later is not installed' },
  go: { find: () => (answers('go', ['version']) ? 'go' : null), start: async (_, root, file) => [await buildGo(root, file), []], built: 'folder', env: { GODEBUG: 'randautoseed=0,randseednop=0' }, missing: 'Go is not installed' },
  ruby: { find: ruby, start: ([command, ...args], root, file, home) => [command, [...args, '-W0', FILE.ruby], { BUNDLE_GEMFILE: join(home, 'Gemfile') }], facts: (root) => ({ roots: rubyRoots(root) }), missing: 'Ruby 2.7 or later is not installed' },
  php: { find: () => (answers('php', ['-r', 'exit(PHP_VERSION_ID >= 80100 ? 0 : 1);']) ? 'php' : null), start: (at) => [at, ['-d', 'display_errors=0', '-d', 'opcache.enable_cli=0', FILE.php]], facts: (root) => ({ files: phpClasses(root) }), missing: 'PHP 8.1 or later is not installed' },
  java: { find: jdk, start: (_, root, file, home) => buildJava(root, home, file), built: 'file', missing: 'no JDK (11 or later) is installed' },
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
const toolsOf = (lang, home) => once(`tools ${lang} ${home}`, () => GUESTS[lang].find(home));
const factsOf = (lang, root) => once(`facts ${lang} ${root}`, () => GUESTS[lang].facts?.(root));
/** The command of a guest: one for all files, or one built for a file or its folder. */
const commandOf = (lang, home, root, file) => { const G = GUESTS[lang]; return once(`command ${lang} ${G.built ? `${root} ${G.built === 'file' ? file : posix.dirname(file)}` : home}`, async () => G.start(toolsOf(lang, home), root, file, home)); };
/** Why code in a language cannot be called here, or null. */
export const unable = (lang, home) => (toolsOf(lang, home) ? null : GUESTS[lang].missing);

// What a program says of where it runs, and nothing of what it does: the places of the checkout and of the temp folder,
// addresses of objects, the lines of a trace. The two versions run in different places, so all of it reads the same.
const NOISE = {
  ecma: [], python: [[/\bat 0x[0-9A-Fa-f]+/g, 'at 0x0']], go: [[/\b0x[0-9a-f]{6,}/g, '0x0']], java: [[/@[0-9a-f]{5,8}\b/g, '@0'], [/(\$\$Lambda)[^\s@"]*/g, '$1']], ruby: [[/0x[0-9a-f]{8,}/g, '0x0']], php: [[/#\d+ \(/g, '#0 (']],
};
const TRACE = { python: /^ {2}File ".*", line \d+(?:, in .*)?\n(?: {4}.*\n)*/gm, java: /^\s+at [\w.$/<>]+\(.*\)\n/gm, ruby: /^\s*from .*:\d+:in .*\n/gm };
/** A path as it can stand in a line of JSON: as it is, with the other slashes, and quoted once more. */
const written = (p) => { const one = JSON.stringify(p).slice(1, -1); return [JSON.stringify(one).slice(1, -1), one, p.split(sep).join('/')]; };
const real = (p) => { try { return realpathSync.native(p); } catch { return p; } };
const placesOf = (work, root) => [[work, '<tmp>'], [root, '<root>'], [tmpdir(), '<root>']].flatMap(([p, as]) => [...new Set([p, real(p)])].flatMap(written).map((x) => [x, as]));
/** What was printed or written into a file, as it reads: without colours and traces. */
// eslint-disable-next-line no-control-regex
const readable = (text, lang) => { const t = text.replace(/\u001b\[[0-9;?]*[ -/]*[@-~]/g, '').replace(/\r\n/g, '\n'); return TRACE[lang] ? t.replace(TRACE[lang], '') : t; };
/** The answer to one input, with what it printed and left behind made readable. */
function tidy(r, lang) {
  const { printed, ...rest } = r, said = printed ? readable(printed, lang).trim().slice(0, 4000) : '';
  for (const [f, text] of Object.entries(rest.effects?.files ?? {})) if (typeof text === 'string') rest.effects.files[f] = readable(text, lang);
  if (rest.again) rest.again = tidy(rest.again, lang);
  return said ? { ...rest, printed: said } : rest;
}

/** Where the time went, by what was asked (only kept when WRKR_DEBUG is set). */
export const spent = {};

/**
 * A guest at work, once it is started. `ask(question, ms)` resolves to its lines, or to null once it has stopped; it is
 * stopped when it takes longer than `limitMs` in all, or `ms` for this one question. `about` is what there is to say of
 * it: { load, stoodIn, killed, spoke }.
 */
const QUIET_MS = 10_000;   // so long nothing is heard of a call that is begun: it does not come back (an answer that is waited for has its own, shorter end)
const ALONE = new Set(['inputs', 'watch', 'fresh', 'step']);   // questions that are one call after the other, each telling when it is through
export async function open({ lang = 'ecma', root, home = root, file, timeoutMs = 3000, limitMs = 150_000 }) {
  let command, args, more;
  // (Code that does not build is code that does not load.)
  try { [command, args, more] = await commandOf(lang, home, root, file); } catch (e) { return { ask: async () => null, count: () => 0, lines: () => [], over: () => true, about: { load: { name: 'Error', message: e.message }, stoodIn: [], killed: false, spoke: true }, end: async () => {} }; }
  const child = spawn(command, args, { cwd: root, windowsHide: true, stdio: ['pipe', 'pipe', process.env.WRKR_DEBUG ? 'inherit' : 'ignore'], env: { ...process.env, TZ: 'UTC', LANG: 'C', LC_ALL: 'C', FORCE_COLOR: '0', NO_COLOR: '1', ...GUESTS[lang].env, ...(args[0] === 'exec' ? more : {}) } });
  let since = Date.now();
  const took = (what) => { if (!process.env.WRKR_DEBUG) return; const now = Date.now(), s = spent[what] ??= { n: 0, ms: 0, worst: 0 }; s.n++; s.ms += now - since; s.worst = Math.max(s.worst, now - since); since = now; };
  const about = { load: null, stoodIn: [], killed: false, spoke: false };
  const asked = [];
  let work = null, rest = '', done = null, over = false, places = [];
  const stop = () => { about.killed = true; try { child.kill('SIGKILL'); } catch { /* gone */ } };
  const timer = setTimeout(stop, limitMs);
  let quiet = null, loaded = false;
  const listen = () => { clearTimeout(quiet); if (loaded && ALONE.has(asked.find((a) => !a.over)?.kind)) quiet = setTimeout(stop, QUIET_MS); };
  const hear = (line) => {
    if (!line.trim()) return;
    let r;
    if (!work) { try { r = JSON.parse(line); } catch { return; } if (r.work) { work = r.work; places = placesOf(work, root); return; } }
    for (const [place, as] of places) if (line.includes(place)) line = line.replaceAll(place, as);
    for (const [what, as] of NOISE[lang]) line = line.replace(what, as);
    try { r = JSON.parse(line); } catch { return; }
    about.spoke = true;
    if (r.load) about.load = r.load;
    else if (r.stoodIn) about.stoodIn = r.stoodIn;
    else if (r.loaded) { took('start'); loaded = true; }
    else if (Number.isInteger(r.done)) { took(asked[r.done].kind); asked[r.done].over = true; asked[r.done].answer(asked[r.done].lines); }
    else if (Number.isInteger(r.call)) { const { call, ...said } = r; asked[call]?.lines.push(tidy(said, lang)); }
    listen();
  };
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (c) => { const lines = (rest + c).split('\n'); rest = lines.pop(); lines.forEach(hear); });
  const closed = new Promise((res) => { done = res; });
  child.on('error', () => {});
  child.on('close', (code, signal) => {
    clearTimeout(timer); clearTimeout(quiet);
    if (process.env.WRKR_DEBUG && (code || signal)) console.error(`guest for ${file} ended with ${code ?? signal}`);
    hear(rest);
    // A guest that wrote nothing at all failed before loading anything: say so, never "same answers".
    if (!about.spoke) about.load = { name: 'Error', message: 'the call runner stopped before loading the module' };
    // (Its temp folder, also when the limit stopped it before it could remove it.)
    if (work && basename(work).startsWith('wrkr-calls-')) { try { rmSync(work, { recursive: true, force: true }); } catch { /* best effort */ } }
    over = true;
    for (const a of asked) a.answer(null);
    done();
  });
  child.stdin.on('error', () => {});
  child.stdin.write(`${JSON.stringify({ root, home, file, timeoutMs, ...factsOf(lang, root) })}\n`);
  return {
    ask: (question, ms) => new Promise((said) => {
      const own = ms && setTimeout(stop, ms), answer = (x) => { clearTimeout(own); said(x); };
      if (over) { answer(null); return; } asked.push({ lines: [], answer, kind: question.probe ? 'probe' : question.step ? 'step' : question.fresh ? 'fresh' : question.shape ? 'watch' : question.visits ? 'visits of tests' : question.inputs?.[0]?.includes('"$test"') ? 'inputs with tests' : 'inputs' }); child.stdin.write(`${JSON.stringify(question)}\n`);
    }),
    about,
    count: () => asked.length,
    lines: (n) => asked[n]?.lines ?? [],
    over: (n) => !!asked[n]?.over,
    end: () => { child.stdin.end(); return closed; },
  };
}

/** One question asked of a guest: { load, stoodIn, missing, results: [one per input] }. */
async function answered(guest, call, ms) {
  const n = guest.count(), said = await guest.ask(call, ms), results = [];
  let missing = false;
  for (const { input, missing: gone, ...rest } of said ?? guest.lines(n)) if (gone) missing = true; else results[input] = rest;
  // One that did not come to its end was in the call after the last one it reported: stuck in it when it was stopped for
  // taking too long, else ended by it.
  if (!said && !guest.about.load && !missing && (n === 0 || guest.over(n - 1))) {
    const at = Array.from({ length: call.inputs?.length ?? 1 }).findIndex((_, i) => !results[i]);
    if (at >= 0 && !call.visits && !call.inputs?.[at]?.includes('"$test"')) results[at] = guest.about.killed ? { timeout: true } : { ok: false, error: { name: 'Error', message: 'the program ended' } };
  }
  return { load: guest.about.load, stoodIn: guest.about.stoodIn, missing, results };
}

/** Ask one side all of these questions, of a guest of their own. Resolves to { load, missing, results: [[result per input] per call], stoodIn }. */
export async function runSide({ calls, ...where }) {
  const guest = await open(where), all = calls.map((c) => answered(guest, c));
  await guest.end();
  const said = await Promise.all(all);
  return { load: guest.about.load, stoodIn: guest.about.stoodIn, missing: new Set(said.flatMap((r, n) => (r.missing ? [n] : []))), results: said.map((r) => r.results) };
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
    end: async () => { await last; await guest?.end(); },
  };
}

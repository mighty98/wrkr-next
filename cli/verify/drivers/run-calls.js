// Call-diff inside verify: for each changed source file, the exports the change reaches are called on
// base and on head with the inputs the repo itself uses (calls.js), twice per side, and every input
// that gives a different answer on head is a difference. That is observeCalls: it asks no AI and says
// what was seen, also which changed functions the calls came to. verifyCalls judges it: with an AI
// (broken / intended / unsure) with the diff, as the screen flows are; with no AI a crash or a hang
// on an input the repo itself uses is broken and anything else needs a look.
//
// Diff-guided and additive: a change with no callable source pays nothing, and a failure here never
// blocks the other surfaces' verdict.

import { typedCalls } from './types.js';
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, readdirSync, statSync, symlinkSync, unlinkSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { createHash, randomBytes } from 'node:crypto';
import { checkoutBase } from '../git.js';
import { brokenLinks } from './links.js';
import { EARLY, SPOKEN, TESTED, TEST_IS, TYPED, forget, keep, runSide, spent, unable, workspacesOf } from './guests.js';
import { isWritten, openWritten } from './written.js';
import { languageOf } from '../../../engine/graph/index.mjs';
import { firstDifference, record } from './play.js';
import { watch } from './ways.js';
import {
  loadTypescript, isCallable, isSearchable, changedRanges, scanModule, changedEntries,
  functionsOf, mineCalls, inputsFor, methodInputs, seedsFor, encode, literalsIn, mergeShapes, aligned, onlyRead, valuesFromShape, testedInputs, fewValues, sequenceText, lacks, compareRuns, outcomeText, callText, differenceText, printedText, effectsText, 
} from './calls.js';

const idOf = (...p) => createHash('sha1').update(p.join('\u0000')).digest('hex').slice(0, 12);
const posix = (p) => p.split(sep).join('/');
const git = (root, args) => {
  const r = spawnSync('git', args, { cwd: root, encoding: 'utf8', windowsHide: true, maxBuffer: 64 * 1024 * 1024 });
  return r.status === 0 ? r.stdout : null;
};
export { workspacesOf };
const readSafe = (p) => { try { return readFileSync(p, 'utf8'); } catch { return null; } };

/** The nearest folder at or above `file` (inside root) with a package.json. */
export function packageDirOf(root, file) {
  let d = dirname(resolve(root, file));
  const top = resolve(root);
  while (d.startsWith(top)) {
    if (existsSync(join(d, 'package.json'))) return d;
    if (d === top) break;
    d = dirname(d);
  }
  return top;
}

/** Link each workspace's node_modules from head into the base checkout (same as the root's). Returns the links made. */
export function linkWorkspaceModules(root, baseDir) {
  const made = [];
  for (const dir of Object.values(workspacesOf(root))) {
    const nm = join(dir, 'node_modules');
    const target = join(baseDir, relative(root, dir), 'node_modules');
    if (!existsSync(nm) || existsSync(target) || !existsSync(dirname(target))) continue;
    try { symlinkSync(nm, target, 'junction'); made.push(target); } catch { /* best effort */ }
  }
  return made;
}

/** The changed lines of one file, on both sides, and the literals on them. */
const rangesOf = (root, change, path) => changedRanges(git(root, ['diff', '--unified=0', '--no-color', '--no-ext-diff', change.mergeBase, '--', path]) ?? '');

/** What the change reaches in one JavaScript or TypeScript file, on both sides: [{ path, id, line, via }] by export path. */
function entriesOf(ts, root, change, path) {
  const ranges = rangesOf(root, change, path);
  const headText = readSafe(join(root, path));
  const baseText = git(root, ['show', `${change.mergeBase}:${path}`]);
  if (headText == null) return { entries: [], literals: ranges.literals, text: '' };
  const byPath = new Map();
  let headScan = null;
  for (const [text, r, side] of [[headText, ranges.head, 'head'], [baseText ?? '', ranges.base, 'base']]) {
    let scan;
    try { scan = scanModule(ts, text, path); } catch { continue; }
    if (side === 'head') headScan = scan;
    for (const e of changedEntries(scan, r)) {
      // (Two methods of one class share its path: the method tells them apart.)
      const key = JSON.stringify([e.path, e.method ?? null]);
      // Where the change is, not where the function that reaches it begins: that is the line to look at.
      const at = side === 'head' ? e.via.map((id) => scan.callables.get(id)?.range).filter(Boolean).flatMap(([from, to]) => r.filter(([a, b]) => a <= to && b >= from).map(([a]) => Math.max(a, from))) : [];
      if (!byPath.has(key)) byPath.set(key, { ...e, side, ...(at.length ? { line: Math.min(...at) } : {}) });
    }
  }
  return { entries: [...byPath.values()], literals: ranges.literals, text: headText, changed: ranges.head, scan: headScan };
}

/**
 * The functions of one JavaScript or TypeScript file that the change touches, each by the innermost one with a name:
 * [{ file, name, state, line, base?, head? }], a side as { from, to, lines } with the changed lines that hold code.
 *   state  'changed', 'new' (nothing by this name before) or 'gone'
 * `loose` counts the changed lines of code that stand in no function.
 */
export function changedFunctions(ts, root, change, path) {
  const { hunks } = rangesOf(root, change, path), read = (text) => (text == null ? { functions: [], code: new Set() } : functionsOf(ts, text, path));
  const head = read(readSafe(join(root, path))), base = read(git(root, ['show', `${change.mergeBase}:${path}`])), touched = new Map();
  const around = (side, l) => side.functions.filter((f) => f.from[0] <= l && l <= f.to[0]).sort((a, b) => (a.to[0] - a.from[0]) - (b.to[0] - b.from[0]) || b.from[1] - a.from[1])[0];
  const of = (side, name) => side.functions.find((f) => f.name === name), linesOf = ([from, n], side) => Array.from({ length: n }, (_, i) => from + i).filter((l) => side.code.has(l));
  let loose = 0;
  const touch = (f, side, l) => { if (!f) { loose++; return; } if (!touched.has(f.name)) touched.set(f.name, { base: [], head: [] }); touched.get(f.name)[side].push(l); };
  for (const h of hunks) {
    for (const l of linesOf(h.head, head)) touch(around(head, l), 'head', l);
    for (const l of linesOf(h.base, base)) touch(around(base, l), 'base', l);
  }
  const functions = [...touched].map(([name, lines]) => {
    const b = of(base, name), h = of(head, name), side = (f, own) => (f ? { from: f.from, to: f.to, lines: own } : undefined);
    return { file: path, name, state: b && h ? 'changed' : h ? 'new' : 'gone', line: (h ?? b).from[0], base: side(b, lines.base), head: side(h, lines.head) };
  });
  return { functions, loose };
}

/** The inputs for an entry from the repo's own literal calls, or from the change's literals: { inputs, ctorMined }. */
function inputsFrom(e, lits, mined, ctorMined = [], typed = false) {
  // (Where the types say what fits, a guess says nothing.)
  if (typed && !mined.length) return { inputs: [], ctorMined };
  if (e.method) return { inputs: methodInputs(ctorMined, mined, lits, { arity: e.arity }), ctorMined };
  if (mined.length) return { inputs: inputsFor(mined, lits), ctorMined };
  // Never called with literals in the repo: the change's own literals as a first argument (not "mined").
  return { inputs: e.arity ? inputsFor(seedsFor(lits, e.arity), lits, { max: 24 }).map((i) => ({ ...i, mined: false })) : [{ args: [], mined: false }], ctorMined };
}
const literalInputs = (ts, root, pkgDir, e, lits) => (e.method
  ? inputsFrom(e, lits, minedInputs(ts, root, pkgDir, new Set([e.method])), minedInputs(ts, root, pkgDir, new Set([e.cls, e.path.at(-1)].filter(plainName)), { construct: true }))
  : inputsFrom(e, lits, minedInputs(ts, root, pkgDir, new Set([nameOf(e), e.id.split(/[.#]/).at(-1)].filter(plainName)))));
const minedFor = async (written, path, e, lits) => ({ ...inputsFrom(e, lits, await written.mined(path, e), e.method ? await written.mined(path, e, { construct: true }) : [], TYPED.has(languageOf(path))), reads: written.reads(path, e) });
// Tests run to see what they come to; of those, the ones asked how they call a function, and how many of the calls each makes.
const MAX_RUN = 60, MAX_TESTS = 12, CALLS_OF_ONE = 3;

/** The repo's literal calls to an export, from the package's own files (tests included) on head. */
function minedInputs(ts, root, pkgDir, names, { maxFiles = 4000, maxBytes = 400_000, construct = false } = {}) {
  const rel = posix(relative(root, pkgDir)) || '.';
  const listed = (git(root, ['ls-files', '-co', '--exclude-standard', '--', rel]) ?? '').split('\n').filter((p) => p && isSearchable(p)).slice(0, maxFiles);
  const out = [];
  for (const p of listed) {
    const full = join(root, p);
    try { if (statSync(full).size > maxBytes) continue; } catch { continue; }
    const text = readSafe(full);
    if (text == null) continue;
    for (const args of mineCalls(ts, text, p, names, { construct })) out.push(args);
  }
  return out;
}

const PROBE_INTRO = 'You are the test & verify agent of thewrkr. A developer changed some code; thewrkr calls the changed code before (base) and after (head) the change and compares what comes back. Everything you need is below; do not edit files, run commands or open a browser yourself.';
const PROBE_SCHEMA = {
  type: 'object', required: ['probes'],
  properties: { probes: { type: 'array', items: { type: 'object', required: ['name', 'file', 'code', 'why'], properties: { name: { type: 'string' }, file: { type: 'string' }, code: { type: 'string' }, why: { type: 'string' } } } } },
};

const TEST_CALL = /^(?:it|test|specify)$/;
/**
 * The test case around a line of a test file (the whole `it(...)` / `test(...)` call, setup and
 * expectations), as lines [from, to] (1-based), or null when the line is in no test case.
 */
export function testCaseAround(ts, text, path, line, { maxLines = 60 } = {}) {
  let sf;
  try { sf = ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true, /\.tsx?$/.test(path) ? ts.ScriptKind.TS : ts.ScriptKind.JS); } catch { return null; }
  const lineOf = (pos) => sf.getLineAndCharacterOfPosition(pos).line + 1;
  let best = null;
  const walk = (n) => {
    const from = lineOf(n.getStart(sf)), to = lineOf(n.end);
    if (from > line || to < line) return;
    if (ts.isCallExpression(n)) {
      const c = n.expression;
      const callee = ts.isIdentifier(c) ? c.text : ts.isPropertyAccessExpression(c) && ts.isIdentifier(c.expression) ? c.expression.text : null;
      if (callee && TEST_CALL.test(callee) && to - from < maxLines) best = [from, to];
    }
    ts.forEachChild(n, walk);
  };
  walk(sf);
  return best;
}

/** The repo's own calls of a name, tests first: each whole test case, else the lines around it. */
function usageOf(ts, root, pkgDir, name, { max = 2, around = 4 } = {}) {
  const rel = posix(relative(root, pkgDir)) || '.';
  const hits = (git(root, ['grep', '-n', '-F', '-e', `${name}(`, '--', rel]) ?? '').split('\n').filter(Boolean)
    .map((l) => { const m = /^(.+?):(\d+):/.exec(l); return m ? { path: m[1], line: Number(m[2]) } : null; })
    .filter((h) => h && (isSearchable(h.path) || SPOKEN.includes(languageOf(h.path))));
  hits.sort((a, b) => Number(!/test|spec/.test(a.path)) - Number(!/test|spec/.test(b.path)));
  const out = [];
  const shown = new Set();
  for (const h of hits) {
    if (out.length >= max) break;
    const text = readSafe(join(root, h.path)) ?? '';
    const lines = text.split('\n');
    const tc = /test|spec/.test(h.path) && ts ? testCaseAround(ts, text, h.path, h.line) : null;
    const [from, to] = tc ?? [Math.max(1, h.line - around), h.line + around];
    const key = `${h.path}:${from}`;
    if (shown.has(key)) continue;
    shown.add(key);
    out.push(`${h.path}:${from}\n${lines.slice(from - 1, to).join('\n')}`);
  }
  return out;
}

/**
 * The changed exports as they read on head, with the types their parameters name (declared in the
 * same file): what a call must give them. [text], capped.
 */
function sourcesOf(ts, root, path, entries, { changed = [], maxLines = 80, maxChars = 8000 } = {}) {
  const text = readSafe(join(root, path));
  if (text == null) return [];
  const lines = text.split('\n');
  const out = [];
  let size = 0;
  const take = (label, from, to) => {
    // A long one: its first lines (the signature) and the lines around each change in it.
    let keep = [];
    if (to - from + 1 <= maxLines) keep = [[from, to]];
    else {
      keep = [[from, from + 14], ...changed.filter(([a, b]) => b >= from && a <= to).map(([a, b]) => [Math.max(from, a - 12), Math.min(to, b + 12)])];
      keep.sort((x, y) => x[0] - y[0]);
      keep = keep.reduce((m, r) => { const last = m.at(-1); if (last && r[0] <= last[1] + 1) last[1] = Math.max(last[1], r[1]); else m.push([...r]); return m; }, []);
    }
    const body = keep.map(([a, b]) => lines.slice(a - 1, b).join('\n')).join('\n  …\n');
    if (size + body.length > maxChars) return;
    size += body.length;
    out.push(`${label} (${path}:${from})\n${body}${keep.at(-1)[1] < to ? '\n  …' : ''}`);
  };
  const seen = new Set();
  for (const e of entries) {
    if (!e.range || e.side === 'base' || seen.has(e.range.join())) continue;
    seen.add(e.range.join());
    take(nameOf(e), e.range[0], e.range[1]);
  }
  if (!/\.[cm]?tsx?$/.test(path)) return out;
  // The types the changed code's signatures name, from this file.
  let sf;
  try { sf = ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX); } catch { return out; }
  const lineOf = (pos) => sf.getLineAndCharacterOfPosition(pos).line + 1;
  const named = new Set();
  const inRange = (n) => [...seen].some((r) => { const [a, b] = r.split(',').map(Number); const l = lineOf(n.getStart(sf)); return l >= a && l <= b; });
  const refs = (n) => { if (ts.isTypeReferenceNode(n) && ts.isIdentifier(n.typeName)) named.add(n.typeName.text); ts.forEachChild(n, refs); };
  const walk = (n) => { if ((ts.isParameter(n) || ts.isFunctionLike(n)) && inRange(n)) { if (n.type) refs(n.type); } ts.forEachChild(n, walk); };
  walk(sf);
  for (const st of sf.statements) {
    if ((ts.isTypeAliasDeclaration(st) || ts.isInterfaceDeclaration(st)) && named.has(st.name.text)) take(`type ${st.name.text}`, lineOf(st.getStart(sf)), lineOf(st.end));
  }
  return out;
}

/**
 * Ask the AI for call scripts that reach the changed code: [{ name, file, code, why }]. Used where
 * literal inputs cannot reach (a sandbox, a parser fed source text, an object only code can build)
 * and to aim at the changed lines' own edge cases.
 */
async function writeProbes(provider, { root, change, goal, targets, maxProbes = 8 }) {
  const { ask } = await import('../ai.js');
  const ts = loadTypescript();
  const usage = [];
  for (const t of targets) for (const n of t.names.slice(0, 3)) usage.push(...usageOf(ts, root, t.pkgDir, n));
  const sources = targets.flatMap((t) => (ts ? sourcesOf(ts, root, t.path, t.entries ?? [], { changed: t.changed ?? [] }) : []));
  const user = [
    goal ? `What the change should do (from the developer): ${goal}` : null,
    change.message ? `Commit messages:\n${change.message.slice(0, 1500)}` : null,
    'Changed code thewrkr can call (file: what the change reaches):',
    ...targets.map((t) => `- ${t.path}: ${t.names.join(', ')}`),
    ...(sources.length ? ['', 'The changed code as it reads now (head), with the types its parameters name:', ...sources.slice(0, 8).map((x) => `----\n${x}`), '----'] : []),
    '', 'How the repo calls it today (its tests first):', ...usage.slice(0, 8).map((u) => `----\n${u}`), '----',
    '', 'The diff (base → head):', change.diff.slice(0, 40_000), '',
    `Task: write up to ${maxProbes} probes. A probe is ${[...new Set(targets.map((t) => languageOf(t.path)))].map((lang) => TEST_IS[lang]).filter(Boolean).join('; ')}. `
    + 'thewrkr runs every probe on base and on head, twice each, and compares what it returns or throws. Write probes whose result shows what the changed code does for inputs that reach the changed lines: the edge cases the diff suggests (inputs the old and new code treat differently), and the ordinary cases the code is for. '
    + 'Return the plain result as a JSON-friendly value (no asserts, no console output). Deterministic: no network beyond this machine (code that sends requests can be pointed at a server the probe starts on 127.0.0.1, port 0, and closes before it returns), no clocks, ports or random values in the result, no timers over 1 second, write files only under tmp. Use the code as the repo uses it above; never mock or patch the code under test. Build inputs the way the repo builds them (its own parsing, file formats and constructors): never hand-make a value it cannot produce, such as an object with no prototype, a Proxy or a getter that throws. Each probe under 40 lines. Name the changed file each probe reaches in `file`.',
  ].filter((x) => x !== null).join('\n');
  const r = await ask(provider, { model: 'claude-sonnet-5-5', system: PROBE_INTRO, user, schema: PROBE_SCHEMA, maxTokens: 16000 });
  return (r.data?.probes ?? []).filter((p) => typeof p?.code === 'string' && p.code.length < 6000 && typeof p.name === 'string').slice(0, maxProbes);
}

// Inputs per export. Calls take next to no time beside starting the process that makes them.
const MAX_INPUTS = 200;

/** Run async tasks, `n` at a time, in order of starting. */
async function pool(tasks, n = 6) {
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(n, tasks.length) }, async () => { while (next < tasks.length) await tasks[next++](); }));
}

const nameOf = (e) => fullNameOf(e).replace(/\(.*$/, '');
const fullNameOf = (e) => (e.method ? `${e.cls}.${e.method}` : e.path.length ? e.path.at(-1) === 'default' ? e.id : e.path.at(-1) : e.id);
const plainName = (n) => n && /^[\w$]+$/.test(n) && n !== 'default';

// Functions used together in sequences. Every pair of them comes before the changed one, so more of
// them cost their square.
const MAX_TOGETHER = 8;
// How long all sequences of a change may take together (said when it was not enough).
const SEQUENCES_MS = 90_000;

/**
 * Code with a memory: the objects the changed exports of one file belong to, each to be used in
 * sequences (play.js). [{ of, path, make?, names, changed }]
 *   module    exports that share a top-level value with a changed one (a store, a cache, a counter)
 *   instance  the methods of a class one of whose methods changed
 *   answer    the functions a changed export gives out: in what it answers (a factory, a hook), or
 *             handed to a function it was given (a handler, a callback)
 */
export function objectsOf(scan, calls, answers) {
  const out = [];
  const exported = scan.exported.filter((e) => e.path.length === 1 && !e.method && scan.callables.has(e.id));
  const held = (id) => [...scan.topNames.keys()].filter((n) => reads(scan, id, n));
  const changed = calls.filter((c) => !c.probe && !c.entry.method && c.entry.path.length === 1);
  const shared = new Set(changed.flatMap((c) => held(c.entry.id)));
  const names = exported.filter((e) => held(e.id).some((n) => shared.has(n))).map((e) => e.path[0]);
  const own = changed.map((c) => c.entry.path[0]).filter((n) => names.includes(n));
  if (own.length && names.length > 1) out.push({ of: 'module', path: [], names: [...new Set([...own, ...names])].slice(0, MAX_TOGETHER), changed: own });
  for (const c of calls) {
    if (c.probe || c.entry.of) continue;
    if (c.entry.method) {
      const methods = [...(scan.classes.get(c.entry.cls)?.keys() ?? [])];
      const mine = out.find((o) => o.of === 'instance' && JSON.stringify(o.path) === JSON.stringify(c.entry.path));
      if (mine) { mine.changed.push(c.entry.method); mine.names = [...new Set([...mine.changed, ...mine.names])].slice(0, MAX_TOGETHER); mine.changed = mine.changed.slice(0, MAX_TOGETHER); }
      else if (methods.length > 1) out.push({ of: 'instance', path: c.entry.path, make: c.inputs.find((x) => x.args.ctor)?.args.ctor ?? [], names: [...new Set([c.entry.method, ...methods])].slice(0, MAX_TOGETHER), changed: [c.entry.method] });
    } else {
      // The first input that made it give something out.
      const given = Array.from(answers.get(c) ?? [], givenOut), at = given.findIndex((names) => names.length);
      if (at < 0) continue;
      const names = given[at].slice(0, MAX_TOGETHER);
      out.push({ of: 'answer', path: c.entry.path, make: c.inputs[at].args, names, changed: names });
    }
  }
  return out;
}

/** The names of the functions a call gave out, as call-runner.cjs `handout` names them. */
function givenOut(r) {
  const isFn = (x) => x && typeof x === 'object' && x.$ === 'function';
  const v = r?.value;
  const names = isFn(v) ? ['()'] : v && typeof v === 'object' && !Array.isArray(v) ? Object.keys(v).filter((k) => isFn(v[k])) : [];
  for (const c of r?.effects?.calls ?? []) c.with.forEach((x, i) => { if (!isFn(x)) return; let k = `${c.call}#${i + 1}`; for (let n = 2; names.includes(k); n++) k = `${c.call}#${i + 1}.${n}`; names.push(k); });
  return names;
}

/** Does a callable read a top-level name, itself or through the module's functions it calls? */
export function reads(scan, id, name, seen = new Set()) {
  const c = scan.callables.get(id);
  if (!c || seen.has(id)) return false;
  seen.add(id);
  return c.refs.has(name) || [...c.refs].some((r) => scan.callables.has(r) && reads(scan, r, name, seen));
}

/** Use one object in the same sequences on both sides. Returns { steps, where } or null. */
async function playBoth({ sides, crew, lang, file, object, literals, until }) {
  const { of, path, make, names, changed } = object;
  const made = make ? { make: encode(make) } : {};
  const probe = names.map((name) => (of === 'module' ? { path: [name], shape: true, inputs: ['[]'] }
    : of === 'instance' ? { path, method: name, ctor: made.make, shape: true, inputs: ['[]'] } : { path, inner: name, ...made, shape: true, inputs: ['[]'] }));
  const using = async (work) => { const guests = sides.map((side) => keep({ ...side, lang, file, stays: true })); try { return await work(guests); } finally { await Promise.all(guests.map((g) => g.end())); } };
  const watched = (guests) => Promise.all(guests.map((guest) => Promise.all(probe.map((q) => watch(guest, q)))));
  const [bs, hs] = await (crew ? watched(crew) : using(watched));
  const values = {};
  names.forEach((name, i) => {
    const b = bs[i], h = hs[i];
    values[name] = fewValues(mergeShapes(shapeOf(b), shapeOf(h)), Math.max(b?.arity ?? 0, h?.arity ?? 0), literals, { none: lang !== 'ecma' }).map((args) => encode(args));
  });
  const plan = { of, path, names, changed, values, ...made };
  const sequence = await (crew ? firstDifference(plan, crew, until) : using((guests) => firstDifference(plan, guests, until)));
  if (!sequence) return null;
  // The one that differs again, twice, by new guests: a record that is not the same again says nothing.
  const again = () => using((guests) => Promise.all(guests.map((g) => record(plan, g, sequence))));
  const [one, two] = [await again(), await again()];
  return JSON.stringify(one) === JSON.stringify(two) && one[0] && one[1] ? sequenceText(one[0], one[1]) : null;
}

/** What a watched call says a function reads: one shape, all the ways through it together. */
const shapeOf = (r) => (r?.ways ? r.ways.reduce((a, b) => mergeShapes(a, b), undefined) : r?.shape);

/**
 * What the changed code does when it is called, on base and on head, with the same inputs. No AI, and no word on what is
 * right. `probesFor` may add calls somebody wrote for these targets; `fresh` also calls the files that are new, which
 * have nothing to be compared with.
 * Returns { differences, notes } and, when something was called:
 *   plan       per file { path, lang, scan, calls, idle (those nothing was found to call with) }, a call with its `entry`, its `inputs` and what was `seen`: { base, head }, each
 *              { load, missing, stoodIn, results, ran } by input (guests.js), `differ`, the inputs that differ again,
 *              and `unfit`, those that differ but are left out because the declared types do not allow them
 *   functions  the changed functions (changedFunctions)
 *   places     of each side: { n, file, from, to, line? }, the function at n, and each changed line of it; `ran` counts in this list
 */
export async function observeCalls({ root, change, log = () => {}, probesFor = null, fresh = false, checkout = checkoutBase, maxFiles = 12, maxEntries = 24 }) {
  const here = change.files.filter((f) => f.status !== 'D' && (isCallable(f.path) || isWritten(f.path)));
  if (!here.length) return { notes: [], differences: [] };
  forget();
  const ts = loadTypescript();
  // A language whose own tools are not here is left out, and said.
  const without = new Map();
  for (const lang of new Set(here.map((f) => languageOf(f.path)))) { const why = lang === 'ecma' ? (ts ? null : 'TypeScript is not installed (it parses and loads the changed code)') : unable(lang, root); if (why) without.set(lang, why); }
  const left = [...without.values()].map((why) => `call check skipped: ${why}`);
  const able = here.filter((f) => !without.has(languageOf(f.path)));
  if (!able.length) return { notes: left, differences: [] };
  const files = able.filter((f) => fresh || f.status !== 'A').map((f) => f.path).slice(0, maxFiles), added = new Set(able.filter((f) => f.status === 'A').map((f) => f.path));
  const linked = able.map((f) => f.path).filter(isCallable);

  // Links first: a name imported from a file of the repo that does not export it (no run needed).
  const differences = [];
  let links = [];
  if (linked.length) try { links = brokenLinks(ts, { root, mergeBase: change.mergeBase, files: linked }); } catch (e) { log(`  the link check failed (${String(e.message).slice(0, 160)})`); }
  for (const l of links) {
    differences.push({ id: idOf('call-link', l.file, l.name, l.target), file: l.file, line: l.line, name: l.file, kind: 'link', hard: true, base: 'loaded', head: `does not link: it ${l.text}`, call: null });
  }
  if (links.length) log(`  links: ${links.length} name${links.length === 1 ? '' : 's'} asked of a module that does not export ${links.length === 1 ? 'it' : 'them'} (${links.slice(0, 3).map((l) => `${l.file}: ${l.name}`).join(', ')})`);

  const inFunctions = files.filter(isCallable).map((path) => ({ path, ...changedFunctions(ts, root, change, path) })), functions = inFunctions.flatMap((f) => f.functions);
  const places = Object.fromEntries(['base', 'head'].map((side) => [side, functions.flatMap((f, n) => { const { from, to, lines } = f[side] ?? { lines: [] }; return from ? [{ n, file: f.file, from, to }, ...lines.map((line) => ({ n, file: f.file, from, to, line }))] : []; })]));

  // What to call, and with what.
  const plan = [];
  const targets = [];
  let entryCount = 0;
  const written = files.some(isWritten) ? await openWritten(root, new Set(files.filter(isWritten).map(languageOf))) : null;
  const reached = (await Promise.all(files.map(async (path) => {
    if (!isWritten(path)) { const pkgDir = packageDirOf(root, path); return [{ path, pkgDir, inputsOf: (e, lits) => literalInputs(ts, root, pkgDir, e, lits), ...entriesOf(ts, root, change, path) }]; }
    const { head, literals, words } = rangesOf(root, change, path);
    // (Through callers: another file's functions, reached by this one's change.)
    return (await written.reached(path, head)).map((r) => ({ ...r, pkgDir: root, literals, changed: r.path === path ? head : [], text: readSafe(join(root, r.path)) ?? '', inputsOf: (e, lits) => minedFor(written, r.path, e, lits), words }));
  }))).flat();
  for (const { path, pkgDir, entries, literals, text, changed, scan, inputsOf, words } of reached) {
    const lines = text.split('\n');
    if (!entries.length || plan.some((f) => f.path === path && f.calls.length && !changed.length)) continue;
    targets.push({ path, pkgDir, names: [...new Set(entries.map(nameOf))], entries, changed });
    const calls = [];
    for (const e of entries) {
      if (entryCount >= maxEntries) break;
      // The change's literals, and the entry's own (a status it compares with, a key it looks up).
      const own = e.range ? lines.slice(e.range[0] - 1, e.range[1]).flatMap((l) => literalsIn(l)) : [];
      const lits = [...new Set([...literals, ...own])].slice(0, 16);
      // Kept with no inputs yet: what it reads of its arguments gives some (below).
      calls.push({ entry: e, name: nameOf(e), lits, ...await inputsOf(e, lits) });
      entryCount++;
    }
    if (calls.length) plan.push({ path, lang: languageOf(path), calls, scan, words });
  }
  // Probes somebody writes reach what literal inputs cannot.
  let probes = [];
  if (probesFor && targets.length) {
    try { probes = await probesFor(targets); log(`  the AI wrote ${probes.length} probe${probes.length === 1 ? '' : 's'}`); }
    catch (e) { log(`  the AI could not write probes (${String(e.message).slice(0, 160)})`); }
  }
  for (const lang of new Set(probes.map((p) => languageOf(p.file) ?? 'ecma'))) plan.push({ path: null, lang, calls: probes.filter((p) => (languageOf(p.file) ?? 'ecma') === lang).map((p) => ({ entry: { path: [], line: null, id: p.name }, name: p.name, probe: p, inputs: [{ args: [], mined: false }] })) });
  if (!plan.length && !differences.length) return { notes: [...left, 'calls: the change reaches no exported function'], differences: [], functions, inFunctions };

  let loadFailures = 0;
  let cut = 0;       // objects there was no time left for
  let since = Date.now();
  const phase = (name) => { if (process.env.WRKR_DEBUG) { log(`  ${name}: ${Math.round((Date.now() - since) / 100) / 10} s; ${Object.entries(spent).map(([k, s]) => `${k} ${s.n}x ${Math.round(s.ms / 100) / 10} s, worst ${Math.round(s.worst / 100) / 10}`).join('; ')}`); for (const k in spent) delete spent[k]; } since = Date.now(); };
  const loadErrors = [];
  const stoodIn = new Set();
  let total = 0;
  let called = 0;    // inputs the code did something with
  const answers = new Map(); // a call -> what each of its inputs answered on head
  const failed = []; // exports that fail on every input, on both sides: [name, why]
  // The base, beside head, with head's dependencies when they are the same.
  let co = null;
  let modLinks = [];
  const crews = new Map();
  if (plan.length) {
    const dir = join(tmpdir(), `wrkr-verify-calls-${change.mergeBase.slice(0, 8)}-${randomBytes(3).toString('hex')}`);
    try { co = checkout(root, change.mergeBase, dir, { log }); }
    catch (e) { if (!differences.length) return { notes: [`call check skipped: could not check out the base (${e.message})`], differences: [], functions, inFunctions }; plan.length = 0; }
    modLinks = co?.dir ? linkWorkspaceModules(root, co.dir) : [];
  }
  if (plan.length) try {
    const sides = [{ root: co.dir, home: root, places: places.base }, { root, home: root, places: places.head }];
    // Each export runs in its own processes (a few at a time): one that never returns cannot hide the others.
    const jobs = plan.flatMap((f) => f.calls.map((c) => ({ f, c })));
    const callOf = (c, extra) => (c.probe ? { probe: c.probe.code, inputs: ['[]'] } : { path: c.entry.path, ...(c.entry.method ? { method: c.entry.method } : {}), ...extra });

    // The guests: for each file two of each side at work, kept from one question to the next.
    const LANES = 2;
    const crewOf = (f, n) => { const k = `${f.lang} ${f.path} ${f.lang === 'ecma' ? n : n % LANES}`; if (!crews.has(k)) crews.set(k, sides.map((side) => keep({ ...side, lang: f.lang, file: f.path }))); return crews.get(k); };
    jobs.forEach((j, n) => { j.c.crew = crewOf(j.f, n); });

    // Which of the project's tests come to which of the changed functions.
    await pool(plan.filter((f) => TESTED.has(f.lang) && f.path).map((f) => async () => {
      const mine = f.calls.filter((c) => !c.entry.of), tests = written.testsAbout(new Set([...f.words, ...mine.flatMap((c) => [...c.entry.path, c.entry.method ?? ''])]), MAX_RUN);
      if (!mine.length || !tests.length) return;
      const { results } = await mine[0].crew[1].ask({ visits: mine.map((c) => callOf(c)), inputs: tests }, 60_000);
      mine.forEach((c, k) => { c.tests = tests.filter((_, i) => results[i]?.came[k]).slice(0, MAX_TESTS); });
    }));

    // What each export reads of its arguments, on both sides: inputs built from that.
    await pool(jobs.filter(({ c }) => !c.probe).map(({ f, c }) => async () => {
      // How the project's own tests call it, with the objects they make for it.
      if (c.tests?.length) {
        const asked = c.tests.flatMap((t) => Array.from({ length: CALLS_OF_ONE }, (_, call) => ({ $test: { ...t, call } })));
        const { results: told } = await c.crew[1].ask(callOf(c, { inputs: asked.map(encode) }), 60_000);
        c.inputs.unshift(...testedInputs(asked.flatMap((x, i) => (told[i]?.given ? [{ ...x, given: told[i].given, named: told[i].named, values: told[i].values }] : [])), c.lits));
      }
      if (c.entry.byTests) { c.inputs = c.inputs.filter((x) => x.args.$test); return; }
      const ctor = c.ctorMined?.length ? { ctor: encode(c.ctorMined[0]) } : {};
      const none = f.lang !== 'ecma';
      const both = (call) => Promise.all(c.crew.map((guest) => watch(guest, call)));
      const seen0 = await both(callOf(c, { shape: true, ...ctor, inputs: ['[]'] }));
      let shape = mergeShapes(...seen0.map(shapeOf));
      if (!shape?.k) return;
      // One shape for each way through the code gives an input that takes it.
      const ways = seen0.flatMap((r) => r?.ways ?? []).map((w) => aligned(w, shape));
      if (seen0.some((r) => r?.typed)) shape = onlyRead(shape, c.reads);
      else if (!ways.length) {
        // A second round with values built from the first (false and empty ones too) shows what the
        // code reads behind the branches a probe, always truthy, never took.
        const seeds = [...valuesFromShape(shape, c.lits, { max: 1, falsy: true }), ...valuesFromShape(shape, c.lits, { max: 10 })].map((args) => encode(args));
        if (seeds.length) shape = mergeShapes(shape, mergeShapes(...(await both(callOf(c, { shape: true, ...ctor, seeds, inputs: ['[]'] }))).map(shapeOf)));
      }
      const seen = new Set();
      const add = (args, whole) => { const k = encode(args); if (seen.has(k) || c.inputs.length >= MAX_INPUTS) return; seen.add(k); c.inputs.push({ args, mined: false, part: lacks(args, whole, none) }); };
      const made = c.entry.method ? c.ctorMined[0] ?? valuesFromShape(shape, c.lits, { prefix: 'c', max: 1, none })[0] ?? [] : null;
      // (An object nobody makes with plain values: made with what its constructor reads, or asks for.)
      if (made?.length && !c.ctorMined.length) c.inputs = c.inputs.map((x) => (x.args.ctor && !x.args.ctor.length ? { ...x, args: { ...x.args, ctor: made } } : x));
      const [whole] = valuesFromShape(shape, c.lits, { max: 1, none });
      for (const x of c.inputs) seen.add(encode(x.args));
      for (const way of ways) {
        const [args = []] = valuesFromShape(way, c.lits, { max: 1, none });
        const own = Object.keys(way.k ?? {}).some((k) => k[0] === 'c') ? valuesFromShape(way, c.lits, { prefix: 'c', max: 1, none })[0] ?? made : made;
        add(c.entry.method ? { ctor: own, args } : args, c.entry.method ? { ctor: made, args: whole } : whole);
      }
      if (c.entry.method) {
        const ctor = made;
        const values = valuesFromShape(shape, c.lits, { max: MAX_INPUTS, none });
        // What the object was made with can say no as well: a card reader it was given, a store.
        const full = { ctor, args: values[0] ?? [] };
        for (const other of c.ctorMined.length ? [] : valuesFromShape(shape, c.lits, { prefix: 'c', max: MAX_INPUTS / 4, none }).slice(1)) add({ ctor: other, args: full.args }, full);
        for (const args of values) add({ ctor, args }, full);
      } else { const values = valuesFromShape(shape, c.lits, { max: MAX_INPUTS, none }); for (const args of values) add(args, values[0]); }
    }));
    await pool(plan.map((f) => async () => {
      f.idle = f.calls.filter((c) => !c.inputs.length);
      f.calls = f.calls.filter((c) => c.inputs.length);
      // (Nothing to call it with, or could it not even be loaded?)
      if (f.idle.length) { const [base, head] = await Promise.all(f.idle[0].crew.map((guest) => guest.ask(callOf(f.idle[0], { inputs: [] })))); for (const c of f.idle) c.seen = { base, head }; }
    }));
    for (const f of plan) {
      if (f.path) log(`  ${f.path}: ${f.calls.map((c) => `${c.name} (${c.inputs.filter((i) => i.mined).length} calls in the repo, ${c.inputs.length} inputs)`).join(', ') || 'nothing to call it with'}`);
      total += f.calls.reduce((m, c) => m + c.inputs.length, 0);
    }
    log(`calls: ${entryCount} changed export${entryCount === 1 ? '' : 's'}${probes.length ? ` and ${probes.length} AI probes` : ''}, ${total} calls, base vs head`);

    phase('inputs');
    // Each export on base and on head; what differs once more in new processes, up to the last input that does: a
    // difference that is not the same again says nothing.
    const loadFailed = new Map();
    const loadBroke = new Set();
    await pool(jobs.filter(({ f, c }) => f.calls.includes(c)).map(({ f, c }) => async () => {
      const inputs = c.inputs.map((i) => encode(i.args));
      const [b1, h1] = await Promise.all(c.crew.map((guest) => guest.ask(callOf(c, { inputs }))));
      c.seen = { base: b1, head: h1 };
      if (added.has(f.path)) return;
      let found = compareRuns({ inputs: c.inputs, base: [b1.results, b1.results], head: [h1.results, h1.results] });
      if (found.length || (h1.load && !b1.load)) {
        // (A call a test makes stands alone: of those, only the ones that differ.)
        const last = Math.max(0, ...found.map((d) => d.at)), differ = new Set(found.map((d) => d.at)), again = inputs.map((_, i) => i).filter((i) => i <= last && (!c.inputs[i].args.$test || differ.has(i)));
        const [b2, h2] = await Promise.all(sides.map(async (side) => {
          const r = await runSide({ ...side, lang: f.lang, file: f.path, calls: [callOf(c, { inputs: again.map((i) => inputs[i]) })] }), at = [];
          r.results[0].forEach((x, k) => { at[again[k]] = x; });
          return { ...r, results: [at] };
        }));
        if (h1.load && (!h2.load || b2.load)) return;
        found = compareRuns({ inputs: c.inputs, base: [b1.results, b2.results[0]], head: [h1.results, h2.results[0]] });
        // (What the repo itself does is no question of types.)
        if (found.length && f.path && f.lang === 'ecma') { f.may ??= typedCalls(ts, root, f.path); const fits = (d) => d.input.mined || d.input.args.$test || f.may(c.entry, d.input.args); c.unfit = found.filter((d) => !fits(d)).map((d) => d.at); found = found.filter((d) => !c.unfit.includes(d.at)); }
      }
      c.differ = found.map((d) => d.at);
      // A module missing on head only: the change asks for something that is not there.
      const headOnly = h1.stoodIn.filter((m) => !b1.stoodIn.includes(m));
      if (f.path && headOnly.length && !b1.load) {
        if (!loadBroke.has(f.path)) { loadBroke.add(f.path); differences.push({ id: idOf('call-load', f.path), file: f.path, line: null, name: f.path, kind: 'load', hard: true, base: 'loaded', head: `failed to load: Cannot find module '${headOnly[0]}'`, call: null }); }
        return;
      }
      for (const m of [...b1.stoodIn, ...h1.stoodIn]) stoodIn.add(m);
      if (f.path && h1.load && !b1.load) {
        // The module loads on base and not on head: every caller of it breaks.
        if (!loadBroke.has(f.path)) { loadBroke.add(f.path); differences.push({ id: idOf('call-load', f.path), file: f.path, line: null, name: f.path, kind: 'load', hard: true, base: 'loaded', head: `failed to load: ${h1.load.name}: ${h1.load.message}`.slice(0, 300), call: null }); }
        return;
      }
      if (b1.load || h1.load) { const e = h1.load ?? b1.load; if (!loadFailed.has(f.path)) loadFailed.set(f.path, `${f.path}: ${e.name}: ${String(e.message).split('\n')[0].slice(0, 160)}`); return; }
      if (b1.missing || h1.missing) return;
      // An input that fails on both versions, before the code asked for anything, checked nothing: a
      // component that needs a page, an object that only the app can build.
      const did = (r) => r && (r.ok || r.timeout || r.effects?.calls?.length);
      const answered = c.inputs.filter((x, i) => did(b1.results[i]) || did(h1.results[i])).length;
      called += answered;
      answers.set(c, h1.results);
      if (process.env.WRKR_DEBUG) for (const m of new Set(h1.results.filter((r) => r?.error).map((r) => `${r.error.name}: ${r.error.message}`)).values()) log(`    ${c.name} fails: ${m.slice(0, 200)}`);
      if (!answered && !c.probe) failed.push([c.name, h1.results[0]?.error?.message]);
      // A few per export: crashes first, then changed values, the repo's own inputs before variations.
      const RANK = { throws: 0, hangs: 0, value: 1, printed: 1, effects: 1, 'stopped-throwing': 2 };
      // Among changed values, one the head lost (the base had something, the head has nothing) says most.
      const empty = (v) => v == null || v === '' || (v && typeof v === 'object' && (v.$ === 'undefined' || (Array.isArray(v) ? !v.length : !Object.keys(v).length)));
      const lost = (d) => Number(d.kind === 'value' && !empty(d.base.value) && empty(d.head.value));
      // (What a whole input shows says more than what one with a part missing does: callers give whole ones.)
      found.sort((x, y) => (y.hard - x.hard) || (!!x.input.part - !!y.input.part) || (RANK[x.kind] - RANK[y.kind]) || (lost(y) - lost(x)) || (y.input.mined - x.input.mined));
      for (const d of found.slice(0, 3)) {
        const text = c.probe ? `the probe "${c.name}"` : callText(c.name, d.input.args);
        differences.push({
          id: idOf('call', f.path ?? 'probe', JSON.stringify(c.entry.path), c.entry.method ?? '', c.probe ? c.probe.code : encode(d.input.args)),
          file: c.probe ? c.probe.file : f.path, line: c.entry.line, name: c.probe ? c.name : `${c.name}()`, kind: d.kind, hard: d.hard, call: d.second ? `${text}, twice with the same objects` : text, mined: d.input.mined,
          ...(c.probe ? { code: c.probe.code, why: c.probe.why } : {}),
          base: outcomeText(d.base), head: outcomeText(d.head), where: d.kind === 'value' ? differenceText(d.base.value, d.head.value) : d.kind === 'printed' ? printedText(d.base.printed, d.head.printed) : d.kind === 'effects' ? effectsText(d.base.effects, d.head.effects) : null, entry: [c.entry.path.join('.') || '(module)', c.entry.method].filter(Boolean).join('#'),
        });
      }
    }));
    // Nothing to see in single calls: code with a memory shows it only after others have run.
    const found = (f, names) => differences.some((d) => d.file === f.path && names.some((n) => d.name === `${n}()` || d.name.endsWith(`.${n}()`)));
    const until = Date.now() + SEQUENCES_MS;
    phase('calls');
    await pool(plan.filter((f) => f.path && f.scan && !loadFailed.has(f.path) && !loadBroke.has(f.path)).flatMap((f) => objectsOf(f.scan, f.calls, answers).filter((o) => !found(f, o.changed))
      .map((object, n) => async () => {
      const lits = [...new Set(f.calls.flatMap((c) => c.lits ?? []))].slice(0, 16);
      if (Date.now() > until) { cut++; return; }
      const d = await playBoth({ sides, crew: f.lang === 'ecma' ? null : crewOf(f, n), lang: f.lang, file: f.path, object, literals: lits, until: Math.min(until, Date.now() + 60_000) });
      if (!d) return;
      const call = f.calls.find((c) => (object.of === 'module' ? c.entry.path[0] === object.changed[0] : JSON.stringify(c.entry.path) === JSON.stringify(object.path)));
      const at = object.of === 'module' ? '' : `${object.path.at(-1) ?? ''}.`;
      differences.push({ id: idOf('sequence', f.path, object.of, JSON.stringify(object.path), d.steps), file: f.path, line: call?.entry.line ?? null, name: `${at}${object.changed[0]}()`, kind: 'sequence', hard: false, call: d.steps, mined: false, base: '', head: '', where: d.where, entry: `${at}${object.changed[0]}` });
    })), 2);
    phase('sequences');
    // The pool finishes in any order: the report does not.
    differences.sort((x, y) => String(x.file ?? '').localeCompare(String(y.file ?? '')) || String(x.entry ?? '').localeCompare(String(y.entry ?? '')));
    loadFailures = loadFailed.size;
    loadErrors.push(...loadFailed.values());
  } finally {
    await Promise.all([...crews.values()].flat().map((guest) => guest.end()));
    for (const l of modLinks) { try { unlinkSync(l); } catch { try { rmSync(l, { force: true }); } catch { /* best effort */ } } }
    try { co?.remove?.(); } catch { /* best effort */ }
  }

  return { differences, notes: left, plan, functions, inFunctions, places, probes: probes.length, entryCount, total, called, failed, cut, stoodIn, loadFailures, loadErrors };
}

/**
 * Returns { findings, notes, differences }. `checkout`, `provider`/`judge` are injectable for tests.
 * opts: { root, change, log, provider?, judge?, goal?, checkout?, maxFiles?, maxEntries? }
 */
export async function verifyCalls({ root, change, log = () => {}, provider = null, judge = null, writeProbe = null, goal = null, ...rest }) {
  const observed = await observeCalls({ root, change, log, ...rest, ...(provider ? { probesFor: (targets) => (writeProbe ?? writeProbes)(provider, { root, change, goal, targets }) } : {}) });
  const { differences, notes, plan, probes, entryCount, total, called, failed, cut, stoodIn, loadFailures, loadErrors } = observed;
  if (!plan) return { findings: [], notes, differences };

  // The verdict.
  let verdicts = {};
  // A broken link is not behaviour to judge: the file does not compile or load, whatever was meant.
  const judged = differences.filter((d) => d.kind !== 'link');
  if ((provider || judge) && judged.length) {
    log(`  AI judges ${judged.length} call difference${judged.length === 1 ? '' : 's'}`);
    try {
      const ask = judge ?? (await import('../ai.js')).judge;
      verdicts = await ask(provider, {
        change, goal, intro: PROBE_INTRO, what: 'Calls of the changed code that answered differently on head than on base (the same input on both):',
        differences: judged.map((d) => ({ id: d.id, name: d.code ? `${d.call} (${d.why})` : d.call ? `the call ${d.call}` : `loading ${d.file}`, route: d.file, stepsText: d.code ? `\n${d.code.slice(0, 1500)}` : d.call ?? `load ${d.file}`, base: d.where ? `${d.base} (the answers differ ${d.where})` : d.base, head: d.head })),
      });
    } catch (e) { verdicts = {}; log(`  the AI judgment failed (${String(e.message).slice(0, 160)})`); }
  }
  const findings = [];
  const seen = new Set();
  for (const d of differences) {
    const v = verdicts[d.id];
    const verdict = v?.verdict ?? (d.hard ? 'broken' : 'unsure');
    if (verdict === 'intended') continue;
    // One finding per export: its first difference that is broken, else its first.
    const key = `${d.file}\u0000${d.entry ?? ''}`;
    const broke = verdict === 'broken';
    if (seen.has(key) && !broke) continue;
    if (seen.has(key)) { const i = findings.findIndex((x) => x.key === key && x.severity !== 'high'); if (i < 0) continue; findings.splice(i, 1); }
    seen.add(key);
    findings.push({
      key, id: d.id, rule: d.kind === 'link' ? 'verify/broken-link' : broke ? 'verify/broken-call' : 'verify/changed-call', severity: broke ? 'high' : 'medium',
      title: broke ? `Broken: ${d.name}` : `Changed, needs a look: ${d.name}`,
      message: [v?.why, d.call ? (d.where ? `Called ${d.call}: ${d.kind === 'effects' || d.kind === 'sequence' ? '' : 'the answer changed, '}${d.where}.` : `Called ${d.call}: before the change it ${d.base}; with the change it ${d.head}.`) : `The module ${d.head} (it loaded before the change).`].filter(Boolean).join(' '),
      file: v?.file ?? d.file, ...(Number.isInteger(v?.line) && v.line > 0 ? { line: v.line } : Number.isInteger(d.line) ? { line: d.line } : {}),
      how_checked: `${d.kind === 'link' ? "read what each file of the repo imports and exports, on base and on head" : d.code ? 'a call script the AI wrote, run on base and head' : `called on base and head with the same ${d.mined ? 'input, taken from a call in the repo' : 'input, a variation of a call in the repo'}`}${v ? `; judged ${verdict} by the AI` : d.kind === 'link' ? '' : d.hard ? '; it crashes or hangs only on head' : ''}`,
      evidence: { call: d.call, base: d.base, head: d.head, ...(d.where ? { where: d.where } : {}), ...(d.code ? { probe: d.code } : {}) },
    });
  }
  for (const f of findings) delete f.key;
  const linkFindings = findings.filter((f) => f.rule === 'verify/broken-link').length;
  const callFindings = findings.length - linkFindings;
  if (linkFindings) notes.push(`calls: ${linkFindings} file${linkFindings === 1 ? '' : 's'} ask${linkFindings === 1 ? 's' : ''} a module of the repo for a name it does not export`);
  if (plan.length) {
    notes.push(callFindings
      ? `calls: ${callFindings} changed export${callFindings === 1 ? '' : 's'} answer differently on head (${total} inputs)`
      : called ? `calls: ${entryCount - failed.length} changed export${entryCount - failed.length === 1 ? '' : 's'} called with ${called} inputs, same answers on base and head`
        : total && !failed.length ? 'calls: no changed export could be called on both versions'
        : total ? null
        : `calls: nothing to call the ${entryCount} changed export${entryCount === 1 ? '' : 's'} with (no literal calls in the repo, and nothing read of the arguments)`);
  } else if (!entryCount && !probes) notes.push('calls: the change reaches no exported function');
  const early = [...new Set(plan.filter((f) => f.path).map((f) => EARLY[f.lang]).filter(Boolean))];
  if (early.length) notes.push(`calls: calling ${early.join(' and ')} code is new here and still misses many bugs: a difference it shows is real, silence proves little`);
  if (failed.length) notes.push(`calls: ${failed.length} changed export${failed.length === 1 ? '' : 's'} not checked, ${failed.length === 1 ? 'it fails' : 'they fail'} on every input outside the app (${failed.slice(0, 2).map(([n, why]) => `${n}: ${String(why ?? 'an error').split('\n')[0].slice(0, 100)}`).join('; ')})`);
  if (cut) notes.push(`calls: ${cut} object${cut === 1 ? ' was' : 's were'} not used in sequences, the ${SEQUENCES_MS / 1000} s for it were over`);
  if (stoodIn.size) notes.push(`calls: modules the code asks for that are not there (${[...stoodIn].slice(0, 4).join(', ')}${stoodIn.size > 4 ? ', …' : ''}, often build output) were replaced by stand-ins on both sides`);
  if (loadFailures) notes.push(`calls: ${loadFailures} changed file${loadFailures === 1 ? '' : 's'} could not be loaded outside the app, so ${loadFailures === 1 ? 'it was' : 'they were'} not called (${loadErrors.slice(0, 2).join('; ')})`);
  // notRun: there was something to call, and none of it could be.
  return { findings, notes: notes.filter(Boolean), differences, notRun: total > 0 && !called && !findings.length };
}

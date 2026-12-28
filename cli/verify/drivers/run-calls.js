// Call-diff inside verify: for each changed source file, the exports the change reaches are called on
// base and on head with the inputs the repo itself uses (calls.js), twice per side, and every input
// that gives a different answer on head is a difference. With an AI the differences are judged
// (broken / intended / unsure) with the diff, as the screen flows are; with no AI a crash or a hang
// on an input the repo itself uses is broken and anything else needs a look.
//
// Diff-guided and additive: a change with no callable source pays nothing, and a failure here never
// blocks the other surfaces' verdict.

import { typedCalls } from './types.js';
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, statSync, symlinkSync, unlinkSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { createHash, randomBytes } from 'node:crypto';
import { checkoutBase } from '../git.js';
import { brokenLinks } from './links.js';
import { EARLY, SEEDS, SPOKEN, TESTED, TEST_IS, TYPED, forget, keep, otherPython, runSide, spent, toolsOf, unable, workspacesOf } from './guests.js';
import { isWritten, openWritten } from './written.js';
import { languageOf } from '../../../engine/graph/index.mjs';
import { WORKTREE, oursOf, testsOf } from '../../../engine/graph/project.mjs';
import { Ends, WHY, noneOf, restOf } from './ends.js';
import { changedLines } from '../ran.js';
import { Lines } from './lines.js';
import { HELD, firstDifference, record } from './play.js';
import { LONG, watch } from './ways.js';
import { compareTests } from './suite.js';
import { MINUTES } from '../watch.js';
import {
  loadTypescript, isCallable, changedLiterals, scanModule, changedEntries, unreached,
  PLACES, mineCalls, firstDiff, inputsFor, methodInputs, seedsFor, encode, literalsIn, mergeShapes, aligned, withoutChance, onlyRead, valuesFromShape, testedInputs, fewValues, sequenceText, lacks, compareRuns, handedText, timesText, outcomeText, callText, differenceText, printedText, effectsText,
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

/** The literals on the changed lines of one file. */
const literalsOf = (root, change, path) => changedLiterals(git(root, ['diff', '--unified=0', '--no-color', '--no-ext-diff', change.mergeBase, '--', path]) ?? '');

/** Of two maps, the keys (of both, or of `both` only those in both) that do not say the same. */
const unlike = (a, b, { both = false } = {}) => new Set([...a.keys(), ...b.keys()].filter((k) => a.get(k) !== b.get(k) && (!both || (a.has(k) && b.has(k)))));

/** What the change reaches in one JavaScript or TypeScript file, on both sides: [{ path, id, line, via }] by export path. Its lines go to `lines`. */
async function entriesOf(ts, root, change, path, lines) {
  const literals = literalsOf(root, change, path);
  const headText = readSafe(join(root, path));
  const baseText = git(root, ['show', `${change.mergeBase}:${path}`]);
  const none = (why) => ({ entries: [], hidden: [], literals, text: '', changed: [], why });
  if (headText == null || baseText == null) return none(headText == null ? WHY.gone : WHY.added);
  const byPath = new Map();
  let scans;
  try { scans = { base: scanModule(ts, baseText, path), head: scanModule(ts, headText, path) }; } catch { return none(WHY.grammar); }
  // A name that is brought from elsewhere now, and an export that stands for something else.
  const leads = (scan) => new Map(scan.exported.filter((e) => !e.method).map((e) => [JSON.stringify(e.path), e.id]));
  const other = unlike(scans.base.imports, scans.head.imports), turned = unlike(leads(scans.base), leads(scans.head), { both: true });
  const { ranges } = await lines.add(path, [baseText, headText], { names: () => ({ other: [...other], links: [scans.base.links, scans.head.links] }) });
  for (const side of ['head', 'base']) {
    const scan = scans[side], r = ranges.lines[side];
    for (const { covers, ...e } of changedEntries(scan, r, { other, turned })) {
      // (Two methods of one class share its path: the method tells them apart.)
      const key = JSON.stringify([e.path, e.method ?? null]), where = covers.map((c) => ({ ...c, side }));
      // Where the change is, not where the function that reaches it begins: that is the line to look at.
      const at = side === 'head' ? e.via.map((id) => scan.callables.get(id)?.range).filter(Boolean).flatMap(([from, to]) => r.filter(([a, b]) => a <= to && b >= from).map(([a]) => Math.max(a, from))) : [];
      if (!byPath.has(key)) byPath.set(key, { ...e, side, both: true, covers: where, ...(at.length ? { line: Math.min(...at) } : {}) }); else byPath.get(key).covers.push(...where);
    }
  }
  const entries = [...byPath.values()];
  return { entries, hidden: unreached(scans.head, ranges.lines.head, entries), literals, text: headText, changed: ranges.head, scan: scans.head };
}

/** The inputs for an entry from the repo's own literal calls, or from the change's literals: { inputs, ctorMined, more: could there be others? }. */
function inputsFrom(e, lits, mined, ctorMined = [], typed = false) {
  const { inputs, most = 80 } = firstInputs(e, lits, mined, ctorMined, typed);
  return { inputs, ctorMined, more: inputs.length >= most || mined.length > 24 || ctorMined.length > 24 };
}
function firstInputs(e, lits, mined, ctorMined, typed) {
  // (Where the types say what fits, a guess says nothing.)
  if (typed && !mined.length) return { inputs: [] };
  if (e.method) return { inputs: methodInputs(ctorMined, mined, lits, { arity: e.arity }) };
  if (mined.length) return { inputs: inputsFor(mined, lits) };
  // Never called with literals in the repo: the change's own literals as a first argument (not "mined").
  return { inputs: e.arity ? inputsFor(seedsFor(lits, e.arity), lits, { max: 24 }).map((i) => ({ ...i, mined: false })) : [{ args: [], mined: false }], most: 24 };
}
const literalInputs = (ts, root, pkgDir, e, lits, ends) => (e.method
  ? inputsFrom(e, lits, minedInputs(ts, root, pkgDir, new Set([e.method]), ends), minedInputs(ts, root, pkgDir, new Set([e.cls, e.path.at(-1)].filter(plainName)), ends, { construct: true }))
  : inputsFrom(e, lits, minedInputs(ts, root, pkgDir, new Set([nameOf(e), e.id.split(/[.#]/).at(-1)].filter(plainName)), ends, { construct: !!e.construct })));
const minedFor = async (written, path, e, lits) => ({ ...inputsFrom(e, lits, await written.mined(path, e), e.method ? await written.mined(path, e, { construct: true }) : [], TYPED.has(languageOf(path))), reads: written.reads(path, e) });
// Tests run to see what they come to; of those, the ones asked how they call a function, and how many of the calls each makes.
const MAX_RUN = 60, MAX_TESTS = 12, CALLS_OF_ONE = 3;

// Which files the project's people wrote, and which of them are tests: asked once for a check.
let ours = null, tests = null;

const MOST_FILES = 4000, MOST_BYTES = 400_000;
/** The repo's literal calls to an export, from the package's own files (tests included) on head. */
function minedInputs(ts, root, pkgDir, names, ends, { construct = false } = {}) {
  const rel = posix(relative(root, pkgDir)) || '.';
  const listed = (git(root, ['ls-files', '-co', '--exclude-standard', '--', rel]) ?? '').split('\n').filter((p) => p && isCallable(p) && !ours.not(p));
  if (listed.length > MOST_FILES) ends.more(`${MOST_FILES} of the ${listed.length} files that could call what changed were read for calls`);
  const out = [];
  for (const p of listed.slice(0, MOST_FILES)) {
    const full = join(root, p);
    try { if (statSync(full).size > MOST_BYTES) { ends.more(`not read for calls, as they are over ${MOST_BYTES / 1000} KB`, p); continue; } } catch { continue; }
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
    .filter((h) => h && !ours.not(h.path) && (isCallable(h.path) || SPOKEN.includes(languageOf(h.path))));
  hits.sort((a, b) => Number(!tests.is(a.path)) - Number(!tests.is(b.path)));
  const out = [];
  const shown = new Set();
  for (const h of hits) {
    if (out.length >= max) break;
    const text = readSafe(join(root, h.path)) ?? '';
    const lines = text.split('\n');
    const tc = tests.is(h.path) && ts ? testCaseAround(ts, text, h.path, h.line) : null;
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
const MAX_INPUTS = 200, MORE = `there was more to call with than was tried (at most ${MAX_INPUTS} inputs for one function)`;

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
 * sequences (play.js). [{ of, path, make?, names, changed, more (functions of it that are too many) }]
 *   module    exports that share a top-level value with a changed one (a store, a cache, a counter)
 *   instance  the methods of a class one of whose methods changed
 *   answer    the functions a changed export gives out: in what it answers (a factory, a hook), or
 *             handed to a function it was given (a handler, a callback)
 */
export function objectsOf(scan, calls, answers) {
  const out = [], isFunction = (id) => { const c = scan.callables.get(id); return !!c && !c.value && !c.construct; };
  const exported = scan.exported.filter((e) => e.path.length === 1 && !e.method && isFunction(e.id));
  const held = (id) => [...scan.topNames.keys()].filter((n) => reads(scan, id, n));
  const changed = calls.filter((c) => !c.probe && !c.entry.method && c.entry.path.length === 1 && isFunction(c.entry.id));
  const shared = new Set(changed.flatMap((c) => held(c.entry.id)));
  const names = exported.filter((e) => held(e.id).some((n) => shared.has(n))).map((e) => e.path[0]);
  const own = changed.map((c) => c.entry.path[0]).filter((n) => names.includes(n));
  if (own.length && names.length > 1) out.push({ of: 'module', path: [], names: [...own, ...names], changed: own });
  for (const c of calls) {
    if (c.probe || c.entry.of || c.entry.construct) continue;
    if (c.entry.method) {
      const methods = [...(scan.classes.get(c.entry.cls)?.keys() ?? [])];
      const mine = out.find((o) => o.of === 'instance' && JSON.stringify(o.path) === JSON.stringify(c.entry.path));
      if (mine) { mine.changed.push(c.entry.method); mine.names = [...mine.changed, ...mine.names]; }
      else if (methods.length > 1) out.push({ of: 'instance', path: c.entry.path, make: c.inputs.find((x) => x.args.ctor)?.args.ctor ?? [], names: [c.entry.method, ...methods], changed: [c.entry.method] });
    } else {
      // The first input that made it give something out.
      const given = Array.from(answers.get(c) ?? [], givenOut), at = given.findIndex((names) => names.length);
      if (at < 0) continue;
      out.push({ of: 'answer', path: c.entry.path, make: c.inputs[at].args, names: given[at], changed: given[at] });
    }
  }
  return out.map((o) => { const names = [...new Set(o.names)]; return { ...o, names: names.slice(0, MAX_TOGETHER), changed: [...new Set(o.changed)].slice(0, MAX_TOGETHER), more: Math.max(0, names.length - MAX_TOGETHER) }; });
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
function reads(scan, id, name, seen = new Set()) {
  const c = scan.callables.get(id);
  if (!c || seen.has(id)) return false;
  seen.add(id);
  return c.refs.has(name) || [...c.refs].some((r) => scan.callables.has(r) && reads(scan, r, name, seen));
}

/** Use one object in the same sequences on both sides: { steps, where } when they part, else what firstDifference says of it. */
async function playBoth({ sides, plain, crew, lang, file, object, literals, until }) {
  const { of, path, make, names, changed } = object;
  const made = make ? { make: encode(make) } : {};
  const probe = names.map((name) => (of === 'module' ? { path: [name], shape: true, inputs: ['[]'] }
    : of === 'instance' ? { path, method: name, ctor: made.make, shape: true, inputs: ['[]'] } : { path, inner: name, ...made, shape: true, inputs: ['[]'] }));
  const using = async (work, of = sides) => { const guests = of.map((side) => keep({ ...side, lang, file, stays: true })); try { return await work(guests); } finally { await Promise.all(guests.map((g) => g.end())); } };
  const watched = (guests) => Promise.all(guests.map((guest) => Promise.all(probe.map((q) => watch(guest, q)))));
  const [bs, hs] = await (crew ? watched(crew) : using(watched));
  const values = {};
  names.forEach((name, i) => {
    const b = bs[i], h = hs[i];
    values[name] = fewValues(mergeShapes(shapeOf(b), shapeOf(h)), Math.max(b?.arity ?? 0, h?.arity ?? 0), literals, { none: lang !== 'ecma' }).map((args) => encode(args));
  });
  const plan = { of, path, names, changed, values, ...made };
  const found = await (crew ? firstDifference(plan, crew, until) : using((guests) => firstDifference(plan, guests, until)));
  if (!found.sequence) return found;
  // The one that differs again, twice, by new guests, with other random numbers: what is not the same again says nothing.
  const again = (seed) => using((guests) => Promise.all(guests.map((g) => record(plan, g, found.sequence))), plain.map((side) => ({ ...side, seed })));
  const sidesOf = [[], []];
  let said = null;
  for (const [n, seed] of SEEDS.entries()) {
    const both = await again(seed);
    if (both.some((r) => !r.steps)) return { once: true };
    both.forEach((r, i) => sidesOf[i].push(r));
    if (!n) continue;
    said = sequenceText(...withoutChance(...sidesOf.map((all) => all.map((r) => r.steps))));
    if (!said) break;
  }
  return said || { once: true };
}

/** What a watched call says a function reads: one shape, all the ways through it together. */
const shapeOf = (r) => (r?.ways ? r.ways.reduce((a, b) => mergeShapes(a, b), undefined) : r?.shape);

/** What a difference is, in words. */
const sayOf = (d) => (!d.call && d.where ? `When ${d.file} is loaded, ${d.where}.`
  : !d.call ? `The module ${d.head} (it loaded before the change).`
  : d.read ? `${d.call} is not the same: ${d.where ?? `it ${d.base} before and ${d.head} now`}.`
  : d.where ? `Called ${d.call}: ${d.kind === 'effects' || d.kind === 'sequence' ? '' : 'the answer changed, '}${d.where}.`
    : `Called ${d.call}: before the change it ${d.base}; with the change it ${d.head}.`);

/**
 * What to call: { plan }, the exports the change reaches, by file: [{ path, pkgDir, lang, scan, entries, changed, calls }].
 * Everything that changed is entered in `ends`, also what is not called, and its lines in `lines`: for that also { met, hidden,
 * told } (Lines.tell). A file with nothing to call in it has `bare`, what it is entered as: it is only loaded.
 */
async function aim({ root, change, ts, files, written, ends, lines, until }) {
  const reached = [], met = [], hidden = new Map(), told = new Set();
  for (const path of files) {
    if (Date.now() > until) { ends.open(ends.enter('file', path, path), WHY.time); told.add(path); continue; }
    if (!isWritten(path)) { const pkgDir = packageDirOf(root, path); reached.push({ from: path, path, pkgDir, inputsOf: (e, lits) => literalInputs(ts, root, pkgDir, e, lits, ends), ...await entriesOf(ts, root, change, path, lines) }); continue; }
    const literals = literalsOf(root, change, path);
    const { brought, ranges: { head } } = await lines.add(path, [git(root, ['show', `${change.mergeBase}:${path}`]) ?? '', readSafe(join(root, path)) ?? ''], { python: toolsOf('python', root) });
    // (Through callers: another file's functions, reached by this one's change.)
    reached.push(...(await written.reached(path, head, brought)).map((r) => ({ ...r, from: path, why: r.scan ? null : WHY.grammar, pkgDir: root, literals, changed: r.path === path ? head : [], text: readSafe(join(root, r.path)) ?? '', inputsOf: (e, lits) => minedFor(written, r.path, e, lits) })));
  }
  const byPath = new Map(), key = (e) => JSON.stringify([e.path, e.method ?? null, e.id]), hangs = new Map();   // hangs: an entry -> the changed lines that lead to it
  for (const r of reached) {
    const f = byPath.get(r.path) ?? byPath.set(r.path, { ...r, lang: languageOf(r.path), entries: [], calls: [], changed: [], literals: [] }).get(r.path);
    for (const e of r.entries) {
      const is = f.entries.find((x) => key(x) === key(e)) ?? (f.entries.push(e), e);
      hangs.set(is, [...new Set([...hangs.get(is) ?? [], ...lines.of(r.from, r.from === r.path ? (e.covers ?? []).filter((c) => c.side !== 'base').map((c) => c.range) : [])])]);
    }
    f.scan ??= r.scan;
    for (const k of ['changed', 'literals']) f[k] = [...new Set([...f[k], ...r[k] ?? []])];
    for (const h of r.hidden) { h.it = ends.enter('function', h.name, r.path, lines.of(r.from)); ends.open(h.it, isWritten(r.path) ? WHY.unnamed : WHY.unreached); }
    if (r.hidden.length) hidden.set(r.path, r.hidden);
    if (r.entries.length || r.hidden.length) continue;
    const it = ends.enter('file', r.path, r.path, lines.of(r.from));
    told.add(r.path);
    if (r.why) ends.open(it, r.why); else if (lines.idle(r.path)) ends.idle(it); else byPath.get(r.path).bare = it;
  }
  // The files that changed first, then those that only use them.
  const all = [...byPath.values()].flatMap((f) => f.entries.map((e) => ({ f, e }))).sort((a, b) => Number(!a.f.changed.length) - Number(!b.f.changed.length));
  for (const { f, e } of all) {
    const it = ends.enter('export', nameOf(e), f.path, hangs.get(e)), x = { path: f.path, entry: e, it, ran: false, unmarked: false };
    met.push(x);
    if (Date.now() > until) { ends.open(it, WHY.time); continue; }
    // The change's literals, and the entry's own (a status it compares with, a key it looks up).
    const own = e.range ? f.text.split('\n').slice(e.range[0] - 1, e.range[1]).flatMap((l) => literalsIn(l)) : [], lits = [...new Set([...f.literals, ...own])];
    // Kept with no inputs yet: what it reads of its arguments gives some (`giveInputs`).
    f.calls.push({ it, met: x, entry: e, name: nameOf(e), lits, ...await f.inputsOf(e, lits) });
  }
  return { plan: [...byPath.values()].filter((f) => f.calls.length || f.bare), met, hidden, told };
}

/** The question for one call; `extra`: its inputs, or what else is asked of it. */
const callOf = (c, extra) => (c.probe ? { probe: c.probe.code, inputs: ['[]'] } : { path: c.entry.path, ...(c.entry.method ? { method: c.entry.method } : {}), ...(c.entry.construct ? { construct: true } : {}), ...extra });

/** What the project's own tests give one export, and what it reads of its arguments, on both sides: inputs built from that. */
async function giveInputs({ f, c }, ends) {
  if (c.more) ends.more(MORE, c.name);
  // How the project's own tests call it, with the objects they make for it.
  if (c.tests?.length) {
    const asked = c.tests.flatMap((t) => Array.from({ length: CALLS_OF_ONE }, (_, call) => ({ $test: { ...t, call } })));
    const { results: told } = await c.crew[1].ask(callOf(c, { inputs: asked.map(encode) }), 60_000);
    if (told.some((r, i) => r?.given && (i + 1) % CALLS_OF_ONE === 0)) ends.more(`of each test, the first ${CALLS_OF_ONE} calls were taken`, c.name);
    c.inputs.unshift(...testedInputs(asked.flatMap((x, i) => (told[i]?.given ? [{ ...x, given: told[i].given, named: told[i].named, values: told[i].values }] : [])), c.lits));
  }
  if (c.entry.byTests) { c.inputs = c.inputs.filter((x) => x.args.$test); return; }
  const ctor = c.ctorMined?.length ? { ctor: encode(c.ctorMined[0]) } : {};
  const none = f.lang !== 'ecma';
  const both = (call) => Promise.all(c.crew.map((guest) => watch(guest, call)));
  const seen0 = await both(callOf(c, { shape: true, arity: c.entry.arity, ...ctor, inputs: ['[]'] }));
  const cut = seen0.filter((r) => r?.left);
  if (cut.length) c.it.but.push(`${Math.max(...cut.map((r) => r.tried))} ways through it were followed in ${LONG / 1000} s, and there were more`);
  let shape = mergeShapes(...seen0.map(shapeOf));
  if (!shape?.k) return;
  // One shape for each way through the code gives an input that takes it.
  const ways = seen0.flatMap((r) => r?.ways ?? []).map((w) => aligned(w, shape));
  if (seen0.some((r) => r?.typed)) shape = onlyRead(shape, c.reads);
  else if (!ways.length) {
    // A second round with values built from the first (false and empty ones too) shows what the
    // code reads behind the branches a probe, always truthy, never took.
    const seeds = [...valuesFromShape(shape, c.lits, { max: 1, falsy: true }), ...valuesFromShape(shape, c.lits, { max: 10 })].map((args) => encode(args));
    if (seeds.length) shape = mergeShapes(shape, mergeShapes(...(await both(callOf(c, { shape: true, arity: c.entry.arity, ...ctor, seeds, inputs: ['[]'] }))).map(shapeOf)));
  }
  const seen = new Set();
  const add = (args, whole) => { const k = encode(args); if (seen.has(k)) return; if (c.inputs.length >= MAX_INPUTS) { ends.more(MORE, c.name); return; } seen.add(k); c.inputs.push({ args, mined: false, part: lacks(args, whole, none) }); };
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
  const wide = () => ends.more(`of what it is given, the first ${PLACES} places were varied`, c.name), values = valuesFromShape(shape, c.lits, { max: MAX_INPUTS, none, cut: wide });
  if (values.length === MAX_INPUTS) ends.more(MORE, c.name);
  if (!c.entry.method) { for (const args of values) add(args, values[0]); return; }
  // What the object was made with can say no as well: a card reader it was given, a store.
  const full = { ctor: made, args: values[0] ?? [] };
  for (const other of c.ctorMined.length ? [] : valuesFromShape(shape, c.lits, { prefix: 'c', max: MAX_INPUTS / 4, none, cut: wide }).slice(1)) add({ ctor: other, args: full.args }, full);
  for (const args of values) add({ ctor: made, args }, full);
}

// Differences of one function that are judged, in the order they were called, the repo's own inputs first. The first one of
// each kind (a crash, a value at another place) comes before a second of the same. How many more there are is said.
const MAX_JUDGED = 3;
/** In what way a call differs. */
const wayOf = (d) => `${d.kind} ${d.kind === 'value' ? firstDiff(d.base.value, d.head.value)?.path : ''}`;

const firstLine = (text, most) => String(text ?? 'an error').split('\n')[0].slice(0, most);

/**
 * Why a file loads on base and not on head, or asks there for a module that is not to be found: every caller of it breaks.
 * (Where the loading was kept from something on head only, that may be why: it says nothing about the change. Nor does it that we did not wait any longer.)
 */
function brokenLoad(b, h) {
  const gone = h.stoodIn.find((m) => !b.stoodIn.includes(m)), kept = h.held.some((x) => !b.held.includes(x));
  return b.load || h.load?.limit ? null : gone ? `Cannot find module '${gone}'` : h.load && !kept ? `${h.load.name}: ${h.load.message}` : null;
}
const loadDifference = (path, broke) => ({ id: idOf('call-load', path), file: path, line: null, name: path, kind: 'load', hard: true, base: 'loaded', head: `failed to load: ${broke}`.slice(0, 300), call: null });

const leftDifference = (path, where) => ({ id: idOf('call-left', path, where), file: path, line: null, name: path, kind: 'left', hard: false, base: 'loaded', head: 'loaded', where, call: null });

/** `of`: what one version said of the loading. What it was kept from before that may be why. */
const openLoad = (it, { load: e, held }, ends) => {
  const [kept] = held.filter((x) => x !== 'the end of the loading' && !e.message.includes(x));
  ends.open(it, WHY.load, `${e.name}: ${firstLine(e.message, 160)}${kept ? `, after this: ${firstLine(kept, 200)}` : ''}`);
};

/**
 * What the loading of a file left in the world and not as before: a field of another file's object, a name of the whole program. In words, or
 * null. (What a changed file gives out itself is compared name by name.) `load` loads it again on both sides.
 */
async function leftOtherwise(b, h, compared, load) {
  if (b.load || h.load) return null;
  const all = [[b.left], [h.left]], own = (k) => { const [, file, name] = /^(.+): (.+)$/.exec(k) ?? []; return compared.has(file) && !name.includes('.'); };
  const text = () => effectsText(...all.map((tries) => ({ world: Object.fromEntries(Object.entries(tries[0]).filter(([k]) => !own(k) && all.every((l) => l.every((x) => JSON.stringify(x[k]) === JSON.stringify(l[0][k]))))) })));
  for (const seed of SEEDS.slice(1)) {
    if (!text()) return null;
    (await load(seed)).forEach((r, i) => { if (!r.load) all[i].push(r.left); });
  }
  return text();
}

/** What there is to say of a file once it is loaded; `f.kept`: what only one version was kept from. */
function loaded(f, [b, h], ends) {
  for (const x of [...b.notes, ...h.notes]) ends.more(x);
  f.kept = firstLine([...h.held.filter((x) => !b.held.includes(x)).map((x) => `with the change, ${x}`), ...b.held.filter((x) => !h.held.includes(x)).map((x) => `before the change, ${x}`)][0] ?? '', 200);
}

/** A file with nothing to call in it is loaded on both sides, and once more when it does not load any more. */
async function loadBoth(f, sides, { ends, differ, compared }) {
  const load = (seed) => Promise.all(sides.map((side) => runSide({ ...side, seed, lang: f.lang, file: f.path, calls: [] }))), [b, h] = await load(), broke = brokenLoad(b, h), left = await leftOtherwise(b, h, compared, load);
  loaded(f, [b, h], ends);
  if (broke && brokenLoad(...await load())) ends.differ(f.bare, differ(null, loadDifference(f.path, broke)));
  else if (h.load && !b.load) openLoad(f.bare, h, ends);
  else if (left) ends.differ(f.bare, differ(null, leftDifference(f.path, left)));
  else ends.open(f.bare, WHY.constants, f.kept);
}

// Where nothing that was compared differs: there it matters what else the code of the two versions did.
const ALIKE = new Set(['same', 'unseen', 'unread', 'beside', 'chance', 'goesOn', 'later', 'differs']);
/**
 * What the calls handed to code outside the project, on both versions (`seen`: the first answers of the guests that watch for it). Where it is not alike in
 * any try it is said, with both: `handed` of a row. (What nobody can see the result of is no finding, and no "the same" either.)
 */
async function watchedFor(rows, seen, { known, again }) {
  const at = (all, r) => all.map((x) => x.results[r.at]), of = rows.filter((r) => ALIKE.has(r.end) && at(seen, r).every(Boolean));
  for (const r of of) { const both = at(seen, r); if (!known || both.some((x) => !x.outward)) r.unwatched = true; else if (both.some((x) => [...x.outward, ...x.again?.outward ?? []].some((y) => y.cut))) r.much = true; }
  await handedIn(of.filter((r) => !r.unwatched), seen.map((x) => x.results), { again: async (seed, open) => (await again(seed, open.map((r) => r.at))).map((x) => x.results) });
}

/** The same of any rows that have a place `at` in the two answers of `first`. `again(seed, rows)`: the two answers once more. */
async function handedIn(rows, first, { again }) {
  const tries = first.map((x) => [x]), text = (r, how) => handedText(...tries.map((all) => all.map((x) => x[r.at])), how), found = rows.filter((r) => text(r));
  let open = found;
  for (const seed of SEEDS.slice(1)) {
    if (!open.length) break;
    (await again(seed, open)).forEach((x, i) => tries[i].push(x));
    open = open.filter((r) => text(r));
  }
  for (const r of found) if (!open.includes(r)) r.vague = true;
  // (`free`: also where only that is looked at whose answer nobody takes.)
  for (const r of open) { r.handed = text(r); r.free = text(r, { free: true }) !== null; }
}

// How a call ends (compareRuns) that does not do the same with marks in the code as without them.
const APART = new Set(['differs', 'otherwise', 'apart']);
/** One export on base and on head with all its inputs: it ends here, or its differences go to `differ`. Its answers on head, or null. */
async function callBoth({ f, c }, { root, ts, sides, ends, lines, differ, stoodIn, compared }) {
  const { it } = c, inputs = c.inputs.map((i) => encode(i.args));
  const ask = (crew) => Promise.all(crew.map((guest) => guest.ask(callOf(c, { inputs })))), alike = (x, y) => compareRuns({ inputs: c.inputs, base: [x.results, x.results], head: [y.results, y.results] });
  const [b1, h1] = await ask(c.plain), seen = c.plain === c.crew ? [b1, h1] : await ask(c.crew);
  let strange = false;   // do the marks change what it does?
  /** Some of the inputs once more, by new guests with other random numbers: [{ results: by the place of each input }]. */
  const others = (of, seed, which) => Promise.all(of.map(async (side) => {
    const r = await runSide({ ...side, seed, lang: f.lang, file: f.path, calls: [callOf(c, { inputs: which.map((i) => inputs[i]) })] }), at = [];
    r.results[0].forEach((x, k) => { at[which[k]] = x; });
    return { ...r, results: at };
  }));
  let rows = alike(b1, h1);
  const again = rows.filter((r) => ['differs', 'otherwise', 'longer'].includes(r.end));
  if (again.length || (h1.load && !b1.load)) {
    // What differs once more in new processes and with other random numbers, up to the last input that does: a difference
    // that is not the same again says nothing. (A call a test makes stands alone: of those, only the ones that differ.)
    const last = Math.max(0, ...again.map((r) => r.at)), which = inputs.map((_, i) => i).filter((i) => i <= last && (!c.inputs[i].args.$test || again.some((r) => r.at === i)));
    const [b2, h2] = await others(sides, SEEDS[1], which);
    if (h1.load && (!h2.load || b2.load)) { ends.open(it, WHY.unsteady, `${h1.load.name}: ${firstLine(h1.load.message, 160)}`); return null; }
    const base = [b1.results, b2.results], head = [h1.results, h2.results], open = new Set(again.map((r) => r.at));
    for (const seed of [null, ...SEEDS.slice(2)]) {
      if (seed) { const [b, h] = await others(sides, seed, which); base.push(b.results); head.push(h.results); }
      const now = compareRuns({ inputs: c.inputs, base, head });
      rows = rows.map((r) => (open.has(r.at) ? now[r.at] : r));
      for (const at of [...open]) if (now[at].end !== 'differs') open.delete(at);
      if (!open.size) break;
    }
    // (What the repo itself does is no question of types.)
    if (f.path && f.lang === 'ecma' && rows.some((r) => r.end === 'differs')) {
      f.may ??= typedCalls(ts, root, f.path);
      rows = rows.map((r) => (r.end === 'differs' && !r.input.mined && !r.input.args.$test && !f.may(c.entry, r.input.args) ? { ...r, end: 'forbidden' } : r));
    }
  }
  const broke = f.path && brokenLoad(b1, h1);
  if (broke) {
    f.broke ??= differ(null, loadDifference(f.path, broke));
    ends.differ(it, f.broke);
    return null;
  }
  for (const m of [...b1.stoodIn, ...h1.stoodIn]) stoodIn.add(m);
  loaded(f, [b1, h1], ends);
  if (b1.load || h1.load) { f.failed = true; openLoad(it, h1.load ? h1 : b1, ends); return null; }
  if (f.path && !f.seen) {
    f.seen = true;
    const left = await leftOtherwise(b1, h1, compared, (seed) => Promise.all(sides.map((side) => runSide({ ...side, seed, lang: f.lang, file: f.path, calls: [] }))));
    if (left) differ(null, leftDifference(f.path, left));
  }
  if (b1.missing || h1.missing) { ends.open(it, b1.missing && h1.missing ? WHY.neither : b1.missing ? WHY.added : WHY.gone); return null; }
  if (process.env.WRKR_DEBUG) for (const m of new Set(h1.results.filter((r) => r?.error).map((r) => `${r.error.name}: ${r.error.message}`))) console.error(`    ${c.name} fails: ${m.slice(0, 200)}`);
  // (Asked all the same: a file that does not load has no inputs either, and that is another reason.)
  if (!inputs.length) { ends.open(it, WHY.nothing); return null; }
  // An input that fails on both versions, before the code asked for anything, checked nothing: a component that needs a
  // page, an object that only the app can build.
  // (A mark that changes what the code does says nothing: the two are asked once more, by themselves.)
  if (seen[0] !== b1 && [[b1, seen[0]], [h1, seen[1]]].some(([x, y]) => alike(x, y).some((r) => APART.has(r.end)))) {
    const fresh = await Promise.all([...sides, ...f.sides].map((side) => runSide({ ...side, lang: f.lang, file: f.path, calls: [callOf(c, { inputs })] }))), [b, h, bm, hm] = fresh.map((r) => ({ ...r, results: r.results[0] }));
    if ([[b, bm], [h, hm]].some(([x, y]) => alike(x, y).some((r) => APART.has(r.end)))) { strange = true; if (c.met) c.met.unmarked = true; }
  }
  await watchedFor(rows, seen, { known: !strange, again: (seed, which) => others(f.sides, seed, which) });
  for (const r of rows) if (!c.met?.unmarked && lines.pass(seen.flatMap((x) => x.results[r.at]?.ran ?? []), r.end) && c.met) c.met.ran = true;
  settle({ f, c }, rows, b1.results, h1.results, { ends, differ });
  return h1.results;
}

/** What came of the calls of one function (`rows`, as compareRuns gives them, and its answers by the place of each): it ends here, or its differences go to `differ`. */
function settle({ f, c }, rows, base, head, { ends, differ }) {
  const { it } = c;
  const isRead = (r) => !!c.entry.value && !r.input.args.length;
  const callOfRow = (r) => { const text = c.probe ? `the probe "${c.name}"` : isRead(r) ? c.name : `${c.entry.construct ? 'new ' : ''}${callText(r.name ?? c.name, r.input.args)}`; return r.second ? `${text}, twice with the same objects` : text; };
  const longer = rows.filter((r) => r.end === 'longer');
  for (const r of longer) r.what = `${callOfRow(r)}: ${timesText(r.base, r.head)}`;
  const did = (r) => r && (r.ok || r.effects?.calls?.length), answered = rows.filter(({ at, end }) => !['longer', 'unseen'].includes(end) && (did(base[at]) || did(head[at]))).length;
  if (rows.some((r) => r.handed)) it.handed = { free: rows.some((r) => r.free), alone: !restOf(rows.map(({ handed, ...r }) => r)).length };
  if (answered) ends.same(it, answered, restOf(rows), noneOf(rows));
  else if (longer.length) ends.open(it, WHY.longer, longer[0].what);
  else if (rows.some((r) => r.end === 'unseen')) ends.open(it, WHY.unseen, rows.find((r) => r.handed)?.handed);
  else if (rows.some((r) => r.end === 'endless')) ends.open(it, WHY.endless);
  else if (rows.every((r) => r.end === 'unanswered')) ends.open(it, WHY.silent);
  else if (rows.every((r) => r.end === 'away')) ends.open(it, WHY.away);
  else ends.open(it, rows.some((r) => r.end === 'otherwise') ? WHY.otherwise : WHY.fails, firstLine(head.find((r) => r?.error)?.error.message, 100));
  const differing = [...Map.groupBy(rows.filter((r) => r.end === 'differs'), wayOf).values()];
  for (const [n, d] of [...differing.map(([first]) => first), ...differing.flatMap(([, ...more]) => more)].entries()) {
    // (What it did beyond that is told with it.)
    const all = (first) => [first, effectsText(d.base.effects, d.head.effects)].filter(Boolean).join(', and ') || null;
    const said = {
      ...(isRead(d) ? { read: true } : {}), call: callOfRow(d), base: outcomeText(d.base), head: outcomeText(d.head), kind: d.kind,
      where: ({ value: () => all(differenceText(d.base.value, d.head.value)), printed: () => all(printedText(d.base.printed, d.head.printed)), effects: () => all() })[d.kind]?.() ?? null,
    };
    if (n >= MAX_JUDGED) { ends.differ(it, { text: sayOf(said), end: { is: 'open', why: `as only the first ${MAX_JUDGED} of a function are judged` } }); continue; }
    differ(it, {
      ...said, ...(d.handed ? { handed: d.handed } : {}), id: idOf('call', f.path ?? 'probe', JSON.stringify(c.entry.path), c.entry.method ?? '', c.probe ? c.probe.code : encode(d.input.args)),
      file: c.probe ? c.probe.file : f.path, line: c.entry.line, name: c.probe || c.entry.value ? c.name : `${c.name}()`, hard: d.hard, mined: d.input.mined,
      ...(c.probe ? { code: c.probe.code, why: c.probe.why } : {}), entry: [c.entry.path.join('.') || '(module)', c.entry.method].filter(Boolean).join('#'),
    });
  }
}

/** The project's tests first (suite.js): each function of the change that one of them comes to is compared with what that gives it. */
async function testBoth({ root, change, checkout, plan, met, hidden, seconds, written, lines, ends, differ, log }) {
  const all = new Map(), noted = {};   // `path name` -> what it is here
  const enter = (path, name, x) => { if (!all.has(`${path} ${name}`)) { all.set(`${path} ${name}`, x); (noted[path] ??= []).push(name); } };
  for (const f of plan.filter((x) => TESTED.has(x.lang) && x.path)) for (const x of met.filter((y) => y.path === f.path && !y.entry.value)) {
    const { of, id, path } = x.entry, at = of?.path ?? f.path, own = of ? of.id.replace('#', '.') : f.scan.callables.get(id)?.q;
    enter(at, own ?? `${path.join('.')}.__init__`, { f, met: x, it: x.it, name: nameOf(x.entry), entry: x.entry });
  }
  for (const [path, list] of hidden) if (TESTED.has(languageOf(path))) for (const h of list) enter(path, h.name, { f: { path }, hidden: h, it: h.it, name: h.name, entry: { path: h.name.split('.'), line: h.range[0], range: h.range, covers: [{ range: h.range }] } });
  if (!all.size) return;
  const near = Object.entries(noted).flatMap(([p, names]) => written.testsTo(p, names.map((owner) => ({ owner })), MAX_RUN).tests.map((t) => t.path));
  const said = await compareTests({ root, change, checkout, noted, marked: lines.marked('python'), seconds, isTest: (p) => tests.is(p), first: [...new Set(near)], log });
  if (said.none) { ends.more(`the project's own tests were not run: ${said.none}`); return; }
  for (const n of said.notes) ends.more(n);
  lines.loaded(said.loaded);
  const whose = ({ of: [path, name] }) => { for (let n = name; ; n = n.slice(0, n.lastIndexOf('.'))) { const x = all.get(`${path} ${n}`); if (x || !n.includes('.')) return x; } };
  for (const [x, rows] of Map.groupBy(said.rows, whose)) {
    // (One that no export leads to is compared now, like any other.)
    if (x.hidden && rows.some((r) => r.end !== 'away')) { x.it.end = null; x.met = { path: x.f.path, entry: x.entry, it: x.it, ran: false, unmarked: false }; met.push(x.met); hidden.set(x.f.path, hidden.get(x.f.path).filter((h) => h !== x.hidden)); }
    if (!x.met) continue;
    for (const r of rows) { if (lines.pass(r.ran, r.end)) x.met.ran = true; if (all.get(r.of.join(' ')) !== x) r.name = r.of[1]; }
    settle({ f: x.f, c: { it: x.it, name: x.name, entry: x.entry } }, rows, said.base, said.head, { ends, differ });
    if (x.it.end?.is === 'same') x.it.but.push('what the calls of its tests left in the variables of the project was not looked at');
    // What differs is known. All else is called with more than the tests give it, after what no test came to.
    if (x.it.differences.length) { if (x.f.calls) x.f.calls = x.f.calls.filter((c) => c.met !== x.met); } else if (x.it.end?.is === 'open') x.it.end = null;
  }
  plan.splice(0, plan.length, ...plan.filter((f) => f.bare || f.calls.length));
}

/** Code with a memory shows a difference only after others have run: each object of a file used in sequences (play.js). */
async function playAll(plan, answers, { sides, ends, lines, differ, crewOf }) {
  const until = Date.now() + SEQUENCES_MS, todo = [];
  for (const f of plan.filter((x) => x.path && x.scan && !x.broke && !x.failed)) for (const [n, object] of objectsOf(f.scan, f.calls, answers).entries()) {
    const last = object.path.at(-1) ?? f.path;
    const mine = f.calls.filter((c) => (object.of === 'module' ? object.changed.includes(c.entry.path[0]) : JSON.stringify(c.entry.path) === JSON.stringify(object.path) && (object.of === 'answer' || object.changed.includes(c.entry.method))));
    const it = ends.enter('object', { module: f.path, instance: last, answer: `what ${last}() gives` }[object.of], f.path, [...new Set(mine.flatMap((c) => c.it.lines))]);
    // Nothing to see in single calls: only then.
    const differs = mine.find((c) => c.it.differences.length);
    if (differs) { ends.open(it, WHY.differs); it.told = differs.it; } else todo.push({ f, n, object, mine, it });
  }
  await pool(todo.map(({ f, n, object, mine, it }) => async () => {
    if (Date.now() > until) { ends.open(it, WHY.time); return; }
    const literals = [...new Set(f.calls.flatMap((c) => c.lits ?? []))];
    const d = await playBoth({ sides: f.sides, plain: sides, crew: f.lang === 'ecma' ? null : crewOf(f, n), lang: f.lang, file: f.path, object, literals, until: Math.min(until, Date.now() + 60_000) });
    if (d.held) ends.more(`of the texts and numbers its state holds, the first ${HELD} were passed on`, it.name);
    if (d.ran?.length && lines.pass(d.ran, 'same')) for (const c of mine) if (c.met) c.met.ran = true;
    if (d.steps) {
      const name = `${object.of === 'module' ? '' : `${object.path.at(-1) ?? ''}.`}${object.changed[0]}`;
      ends.differ(it, differ(mine[0]?.it, { id: idOf('sequence', f.path, object.of, JSON.stringify(object.path), d.steps), file: f.path, line: mine[0]?.entry.line ?? null, name: `${name}()`, kind: 'sequence', hard: false, call: d.steps, mined: false, base: '', head: '', where: d.where, entry: name }));
    } else if (d.once) ends.open(it, WHY.once);
    else if (d.unmade) ends.open(it, WHY.unmade, firstLine(d.unmade, 100));
    else if (d.over || d.stopped === d.tried) ends.open(it, d.over ? WHY.time : WHY.silent, `${d.tried} sequences of calls, no difference so far`);
    else {
      // (The functions it gives out are what was called here.)
      const unread = d.unread.filter((x) => object.of !== 'answer' || x !== 'function');
      ends.same(it, 0, [
        ...(object.more ? [`${object.more} more function${object.more === 1 ? '' : 's'} of it not used, a sequence is made of ${MAX_TOGETHER}`] : []),
        ...(d.stopped ? [`${d.stopped} of ${d.tried} sequences did not come to their end`] : []),
        ...(unread.length ? [`it holds what cannot be read (${unread.slice(0, 4).join(', ')})`] : []),
        ...(d.beside.length ? [`the answers are the same but for ${d.beside.join(' and ')}`] : []),
      ]);
    }
  }), 2);
}

/** The differences as findings: one for each export, its first that is broken, else its first. Each difference gets its end here. */
function findingsOf(differences, verdicts) {
  const findings = new Map();
  for (const d of differences) {
    const v = verdicts[d.id], verdict = v?.verdict ?? (d.hard ? 'broken' : 'unsure'), broke = verdict === 'broken';
    if (verdict === 'intended') { d.end = { is: 'meant', why: v.why ?? '' }; continue; }
    d.end = { is: 'told' };
    const key = `${d.file}\u0000${d.entry ?? ''}`, was = findings.get(key);
    if (was && (!broke || was.severity === 'high')) continue;
    findings.delete(key);
    findings.set(key, {
      d, id: d.id, rule: d.kind === 'link' ? 'verify/broken-link' : broke ? 'verify/broken-call' : 'verify/changed-call', severity: broke ? 'high' : 'medium',
      title: broke ? `Broken: ${d.name}` : `Changed, needs a look: ${d.name}`,
      message: [v?.why, sayOf(d)].filter(Boolean).join(' '),
      file: v?.file ?? d.file, ...(Number.isInteger(v?.line) && v.line > 0 ? { line: v.line } : Number.isInteger(d.line) ? { line: d.line } : {}),
      how_checked: `${d.kind === 'link' ? 'read what each file of the repo imports and exports, on base and on head' : !d.call ? 'loaded on base and on head' : d.code ? 'a call script the AI wrote, run on base and head' : `called on base and head with the same ${d.mined ? 'input, taken from a call in the repo' : 'input, a variation of a call in the repo'}`}${v ? `; judged ${verdict} by the AI` : d.kind === 'link' ? '' : d.hard ? '; it crashes only on head' : ''}`,
      evidence: { call: d.call, base: d.base, head: d.head, ...(d.where ? { where: d.where } : {}), ...(d.code ? { probe: d.code } : {}) },
    });
  }
  return [...findings.values()].map(({ d, ...f }) => {
    // What else of the same function answers differently is told with it.
    const more = (d.it?.differences ?? []).filter((x) => x !== d && x.end?.is !== 'meant');
    return more.length ? { ...f, message: `${f.message} ${more.length} more call${more.length === 1 ? '' : 's'} of it answer${more.length === 1 ? 's' : ''} differently.`, evidence: { ...f.evidence, more: more.map((x) => x.text) } } : f;
  });
}

/**
 * Returns { findings, notes, differences, ends, notRun, compared (what was, in one line, or null), open: [{ what, why, lines }] (what of the change was not), left (the same as one text, or null) }; `ends`: how many of the changed functions that answer
 * differently are told, judged as meant and open, and where each one ended (ends.js). `checkout`, `provider`/`judge` are injectable for tests.
 * opts: { root, change, log, provider?, judge?, goal?, checkout?, maxMinutes? }
 */
export async function verifyCalls({ root, change, log = () => {}, provider = null, judge = null, writeProbe = null, goal = null, checkout = checkoutBase, maxMinutes = MINUTES }) {
  const until = Date.now() + maxMinutes * 60_000;
  ours = oursOf(root, WORKTREE);
  tests = testsOf(root, WORKTREE);
  const textOf = (p) => readSafe(join(root, p)), all = change.files.filter((f) => isCallable(f.path) || isWritten(f.path)), is = (f, ...status) => status.includes(f.status);
  const here = all.filter((f) => !ours.not(f.path, textOf(f.path)) && !tests.is(f.path)), notes = [], ends = new Ends();
  const tested = all.filter((f) => !here.includes(f) && !ours.not(f.path, textOf(f.path))).map((f) => f.path);
  if (tested.length) notes.push(`calls: ${tested.length} changed file${tested.length === 1 ? ' is a test' : 's are tests'} and not called here (${tested.slice(0, 4).join(', ')}${tested.length > 4 ? `, and ${tested.length - 4} more` : ''})`);
  // Whatever else changed, nobody here looks at: it is told.
  const rest = change.files.filter((f) => !here.includes(f) && !tested.includes(f.path)), places = changedLines(root, change.mergeBase, rest);
  for (const f of rest) { const why = all.includes(f) ? ours.not(f.path, textOf(f.path)).why : null; ends.open(ends.enter('file', f.path, f.path, [...places.get(f.path).head].map((l) => `${f.path}:${l}`)), why ? [why, why] : WHY.other); }
  const said = () => ({ ends: ends.result(), compared: ends.compared(), open: ends.unsettled(), left: ends.left() });
  if (!here.length) return { findings: [], notes: [...notes, ...ends.notes()], differences: [], notRun: false, ...said() };
  forget();
  const ts = loadTypescript(), lines = new Lines(), differences = [], stoodIn = new Set();
  /** A difference that is to be judged and told; `it`: the function it is of. */
  const differ = (it, d) => {
    const said = { ...d, text: sayOf(d), end: null };
    differences.push(said);
    if (it) { Object.defineProperty(said, 'it', { value: it }); ends.differ(it, said); }
    return said;
  };
  // A language whose own tools are not here is left out, and said.
  const without = new Map();
  for (const lang of new Set(here.filter((f) => !is(f, 'D')).map((f) => languageOf(f.path)))) { const why = lang === 'ecma' && !ts ? 'TypeScript is not installed (it parses and loads the changed code)' : unable(lang, root); if (why) without.set(lang, why); }
  for (const f of here.filter((x) => without.has(languageOf(x.path)))) { const why = without.get(languageOf(f.path)); ends.open(ends.enter('file', f.path, f.path), [why, why]); }
  const able = here.filter((f) => !without.has(languageOf(f.path))), files = able.filter((f) => !is(f, 'A', 'D')).map((f) => f.path);
  for (const f of able.filter((x) => is(x, 'A', 'D'))) ends.open(ends.enter('file', f.path, f.path), is(f, 'A') ? WHY.added : WHY.gone);

  // Links first: a name imported from a file of the repo that does not export it (no run needed).
  const linked = able.filter((f) => !is(f, 'D')).map((f) => f.path).filter(isCallable);
  let links = [];
  if (linked.length) try { links = brokenLinks(ts, { root, mergeBase: change.mergeBase, files: linked }); } catch (e) { for (const p of linked) ends.open(ends.enter('names', p, p), ['it failed', 'it failed'], firstLine(e.message, 160)); }
  for (const l of links) differ(null, { id: idOf('call-link', l.file, l.name, l.target), file: l.file, line: l.line, name: l.file, kind: 'link', hard: true, base: 'loaded', head: `does not link: it ${l.text}`, call: null });
  if (links.length) log(`  links: ${links.length} name${links.length === 1 ? '' : 's'} asked of a module that does not export ${links.length === 1 ? 'it' : 'them'} (${links.slice(0, 3).map((l) => `${l.file}: ${l.name}`).join(', ')})`);

  // What to call. The AI's probes reach what literal inputs cannot.
  const written = files.some(isWritten) ? await openWritten(root, new Set(files.filter(isWritten).map(languageOf)), ours, tests, (what, name) => ends.more(what, name)) : null;
  const compared = new Set(files), { plan, ...reached } = await aim({ root, change, ts, files, written, ends, lines, until });
  // (Half of the time is for the tests, so that what none of them comes to gets some too.)
  if (written) await testBoth({ root, change, checkout, plan, ...reached, seconds: (until - Date.now()) / 2000, written, lines, ends, differ, log });
  let probes = [];
  if (provider && plan.some((f) => !f.bare)) {
    const targets = plan.filter((f) => !f.bare).map((f) => ({ path: f.path, pkgDir: f.pkgDir, names: [...new Set(f.entries.map(nameOf))], entries: f.entries, changed: f.changed }));
    try { probes = await (writeProbe ?? writeProbes)(provider, { root, change, goal, targets }); log(`  the AI wrote ${probes.length} probe${probes.length === 1 ? '' : 's'}`); }
    catch (e) { notes.push(`calls: the AI could not write probes (${firstLine(e.message, 160)})`); }
  }
  for (const [lang, of] of Map.groupBy(probes, (p) => languageOf(p.file) ?? 'ecma')) plan.push({ path: null, lang, calls: of.map((p) => ({ it: ends.enter('probe', p.name, p.file), entry: { path: [], line: null, id: p.name }, name: p.name, probe: p, inputs: [{ args: [], mined: false }] })) });

  let since = Date.now(), total = 0;
  const phase = (name) => { if (process.env.WRKR_DEBUG) { log(`  ${name}: ${Math.round((Date.now() - since) / 100) / 10} s; ${Object.entries(spent).map(([k, s]) => `${k} ${s.n}x ${Math.round(s.ms / 100) / 10} s, worst ${Math.round(s.worst / 100) / 10}`).join('; ')}`); for (const k in spent) delete spent[k]; } since = Date.now(); };
  // The base, beside head, with head's dependencies when they are the same.
  let co = null;
  if (plan.length) {
    try { co = checkout(root, change.mergeBase, join(tmpdir(), `wrkr-verify-calls-${change.mergeBase.slice(0, 8)}-${randomBytes(3).toString('hex')}`), { log }); }
    catch (e) { for (const it of plan.flatMap((f) => (f.bare ? [f.bare] : f.calls.map((c) => c.it)))) ends.open(it, WHY.base, firstLine(e.message, 160)); }
  }
  if (co) {
    const modLinks = linkWorkspaceModules(root, co.dir), crews = new Map();
    try {
      const loads = new Map(), sides = [{ root: co.dir, home: root, loads }, { root, home: root, loads }];
      // The guests: for each file two of each side at work, kept from one question to the next. (A JavaScript export has its
      // own: one that never returns cannot hide the others.)
      const LANES = 2;
      const crewOf = (f, n, of = f.sides) => { const k = `${f.lang} ${f.path} ${f.lang === 'ecma' ? n : n % LANES} ${of === sides}`; if (!crews.has(k)) crews.set(k, of.map((side) => keep({ ...side, lang: f.lang, file: f.path }))); return crews.get(k); };
      // Each file is loaded with the marks for the changed lines, unless it does not load with them.
      const late = () => Date.now() > until;
      await pool(plan.map((f) => async () => {
        if (late()) { for (const it of f.bare ? [f.bare] : f.calls.map((c) => c.it)) ends.open(it, WHY.time); f.calls = []; return; }
        if (f.bare) { await loadBoth(f, sides, { ends, differ, compared }); return; }
        const marked = lines.marked(f.lang), of = sides.map((side, i) => ({ ...side, marked: marked[i], watches: true }));
        const load = (seed) => Promise.all(of.map((side) => runSide({ ...side, seed, lang: f.lang, file: f.path, calls: [] }))), first = f.path ? await load() : [], itself = { at: 0 };
        for (const r of first) lines.loaded(r.ran);
        f.sides = first.some((r) => r.load) ? sides : of;
        if (first.length && f.sides === of && first.every((r) => r.outward)) await handedIn([itself], first.map((r) => [r]), { again: async (seed) => (await load(seed)).map((r) => [r]) });
        if (itself.handed) ends.more(`while a file is loaded, it hands something else to code outside the project, and what came of that was not seen: ${itself.handed}`, f.path);
        if (f.sides === sides) for (const c of f.calls) if (c.met) c.met.unmarked = true;
      }));
      // First what no test came to, and of that what the project's own code calls the most.
      const jobs = plan.flatMap((f) => f.calls.map((c) => ({ f, c }))).sort((x, y) => Number(x.c.it.inputs > 0) - Number(y.c.it.inputs > 0) || y.c.inputs.filter((i) => i.mined).length - x.c.inputs.filter((i) => i.mined).length);
      // (What is compared are the answers of the code without anything of ours in it.)
      jobs.forEach((j, n) => { j.c.crew = crewOf(j.f, n); j.c.plain = crewOf(j.f, n, sides); });

      // Which of the project's tests come to which of the changed functions.
      await pool(plan.filter((f) => TESTED.has(f.lang) && f.path).map((f) => async () => {
        const mine = f.calls.filter((c) => !c.entry.of), { tests: near, more } = written.testsTo(f.path, mine.map((c) => c.entry), MAX_RUN);
        if (!mine.length || !near.length) return;
        if (more) ends.more(`${MAX_RUN} of the project's tests that lead to a file were run to see how they call it, and there are more`, f.path);
        const { results } = await mine[0].crew[1].ask({ visits: mine.map((c) => callOf(c)), inputs: near }, 60_000);
        const lost = near.filter((_, i) => !results[i]).length;
        if (lost) ends.more(`${lost} of the project's tests that lead to a file could not be run here, so how they call it is not known`, f.path);
        mine.forEach((c, k) => {
          const came = near.filter((_, i) => results[i]?.came[k]);
          c.tests = came.slice(0, MAX_TESTS);
          if (came.length > MAX_TESTS) ends.more(`the calls of ${MAX_TESTS} tests were taken, and more come to it`, c.name);
        });
      }));
      await pool(jobs.filter(({ c }) => !c.probe).map((j) => async () => {
        if (late()) { ends.open(j.c.it, WHY.time); j.c.inputs = []; return; }
        await giveInputs(j, ends);
        // Those that give all it reads first, then those that lack some of it.
        j.c.inputs.sort((x, y) => Number(!!x.part) - Number(!!y.part));
      }));
      for (const f of plan) {
        f.calls = f.calls.filter((c) => c.inputs.length);
        if (f.path && !f.bare) log(`  ${f.path}: ${f.calls.map((c) => `${c.name} (${c.inputs.filter((i) => i.mined).length} calls in the repo, ${c.inputs.length} inputs)`).join(', ') || 'nothing to call it with'}`);
        total += f.calls.reduce((m, c) => m + c.inputs.length, 0);
      }
      log(`calls: ${total} calls, base vs head`);
      phase('inputs');

      // (What was watched so far left something behind: the calls begin anew.)
      await Promise.all([...crews.values()].flat().map((guest) => guest.renew()));
      const answers = new Map();   // a call -> what each of its inputs answered on head
      await pool(jobs.map((j) => async () => { if (late()) { ends.open(j.c.it, WHY.time); return; } const told = await callBoth(j, { root, ts, sides, ends, lines, differ, stoodIn, compared }); if (told) answers.set(j.c, told); }));
      phase('calls');
      await playAll(plan, answers, { sides, ends, lines, differ, crewOf });
      phase('sequences');
    } finally {
      await Promise.all([...crews.values()].flat().map((guest) => guest.end()));
      for (const l of modLinks) { try { unlinkSync(l); } catch { try { rmSync(l, { force: true }); } catch { /* best effort */ } } }
      try { co.remove?.(); } catch { /* best effort */ }
    }
  }

  // The pool finishes in any order: the report does not.
  differences.sort((x, y) => Number(y.kind === 'link') - Number(x.kind === 'link') || String(x.file ?? '').localeCompare(String(y.file ?? '')) || String(x.entry ?? '').localeCompare(String(y.entry ?? '')));
  // A broken link is not behaviour to judge: the file does not compile or load, whatever was meant.
  const judged = differences.filter((d) => d.kind !== 'link');
  let verdicts = {};
  if ((provider || judge) && judged.length) {
    log(`  AI judges ${judged.length} call difference${judged.length === 1 ? '' : 's'}`);
    try {
      verdicts = await (judge ?? (await import('../ai.js')).judge)(provider, {
        change, goal, intro: PROBE_INTRO, what: 'Calls of the changed code that answered differently on head than on base (the same input on both):',
        differences: judged.map((d) => ({ id: d.id, name: d.code ? `${d.call} (${d.why})` : d.call ? `the call ${d.call}` : `loading ${d.file}`, route: d.file, stepsText: d.code ? `\n${d.code.slice(0, 1500)}` : d.call ?? `load ${d.file}`, base: d.where ? `${d.base} (the answers differ ${d.where})` : d.base, head: d.handed ? `${d.head}. It also handed code outside the project ${d.handed}` : d.head })),
      });
    } catch (e) { notes.push(`calls: the AI could not judge the difference${judged.length === 1 ? '' : 's'} (${firstLine(e.message, 160)}), so ${judged.length === 1 ? 'it is' : 'they are'} told as found`); }
  }
  const findings = findingsOf(differences, verdicts);
  const broken = findings.filter((f) => f.rule === 'verify/broken-link').length;
  if (broken) notes.push(`calls: ${broken} file${broken === 1 ? '' : 's'} ask${broken === 1 ? 's' : ''} a module of the repo for a name it does not export`);
  lines.tell(ends, { ...reached, kept: new Map(plan.map((f) => [f.path, f.kept])) });
  notes.push(...ends.notes());
  const early = [...new Set(plan.filter((f) => f.path).map((f) => EARLY[f.lang]).filter(Boolean))];
  if (early.length) notes.push(`calls: calling ${early.join(' and ')} code is new here and still misses many bugs: a difference it shows is real, silence proves little`);
  const python = plan.some((f) => f.lang === 'python') && otherPython(root);
  if (python) notes.push(`calls: ${python}`);
  if (stoodIn.size) notes.push(`calls: modules the code asks for that are not there (${[...stoodIn].slice(0, 4).join(', ')}${stoodIn.size > 4 ? `, and ${stoodIn.size - 4} more` : ''}, often build output) were replaced by stand-ins on both sides`);
  // notRun: there was something to call, and none of it could be.
  return { findings, notes, differences, notRun: total > 0 && !ends.things.some((x) => x.inputs) && !findings.length, ...said() };
}

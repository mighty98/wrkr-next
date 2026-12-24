// How many of the functions a change touches can be run at all, without an AI, on both sides of it? One line per function,
// and the sums. What did not run says why, in the words of the program that refused. Beside it, what was seen: for each
// function one call for each different way through its changed lines. Installs and runs the code of somebody else's
// project: only for a machine that is thrown away afterwards.
//
//   node cli/verify/bench/calls-count.mjs <id in calls-count.json> [folder to write to, out] [cost]
//
// With `cost` every call that ended is made again, one after the other, with and without asking which places ran: what
// that question costs.
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { changes, checkoutBase } from '../git.js';
import { callText, encode, isCallable, loadTypescript, outcomeOf } from '../drivers/calls.js';
import { changedFunctions, observeCalls, reads } from '../drivers/run-calls.js';
import { runSide } from '../drivers/guests.js';
import { typedCalls } from '../drivers/types.js';
import { languageOf } from '../../../engine/graph/index.mjs';

/** Where an input comes from. */
const sourceOf = (x, all) => (x.args.$test ? 'a test of the project' : x.mined ? 'a call in the project' : 'part' in x ? 'what the function reads' : all.some((o) => o.mined) ? 'near a call in the project' : 'a literal of the change');
const count = (list) => { const n = {}; for (const x of list) n[x] = (n[x] ?? 0) + 1; return Object.fromEntries(Object.entries(n).sort((a, b) => b[1] - a[1])); };
const said = (e) => `${e.name}: ${String(e.message ?? '').split('\n')[0]}`.slice(0, 200);

/** The calls that were made, and the inputs of each with the changed lines of the function at n that ran: null for a side where it did not come to it. */
const callsOf = (plan) => plan.filter((p) => p.path).flatMap((p) => [...p.calls, ...(p.idle ?? [])].map((c) => ({ ...c, file: p.path, scan: p.scan })));
const cameTo = (calls, places, n) => calls.flatMap((c) => c.inputs.map((x, i) => ({ c, i, from: sourceOf(x, c.inputs), result: c.seen?.head.results[i], ...Object.fromEntries(['base', 'head'].map((side) => { const l = (c.seen?.[side].ran?.[i] ?? []).map((p) => places[side][p]).filter((p) => p.n === n); return [side, l.length ? l.flatMap((p) => p.line ?? []) : null]; })) })));

/** What an input came to on one side, and the second time with the same objects where that was something else. */
const answered = ({ missing, results }, i) => { const { again, ...r } = (!missing && results[i]) || {}; return !Object.keys(r).length ? null : again && JSON.stringify(again) !== JSON.stringify(r) ? { ...r, again } : r; };

/**
 * What was seen of each changed function: one call for each different way through its changed lines. A way is the lines
 * that ran on each side, how the call ended there, and whether the two sides did the same. Of the calls that take one
 * way the project's own comes first, then one the declared types allow, then one that has everything the
 * function reads, then the shortest.
 */
export function seenOf({ functions = [], places = {}, plan = [], differences = [] }, root) {
  const calls = callsOf(plan), ts = loadTypescript(), types = new Map(), allowed = (c, args) => (types.get(c.file) ?? types.set(c.file, ts && isCallable(c.file) ? typedCalls(ts, root, c.file) : () => true).get(c.file))(c.entry, args);
  return [...functions.map((f, n) => {
    const ways = new Map();
    for (const { c, i, from, base, head } of cameTo(calls, places, n)) {
      if (!base?.length && !head?.length) continue;
      const before = answered(c.seen.base, i), after = answered(c.seen.head, i), lines = { before: base && [...new Set(base)], after: head && [...new Set(head)] };
      const differs = c.differ?.includes(i) ?? false, input = c.inputs[i], own = !!(input.mined || input.args.$test), one = { through: c.name, file: c.file, call: callText(c.name, input.args, Infinity), from, own, types_forbid: !own && !allowed(c, input.args), part: input.part ?? null, differs, before, after };
      const k = JSON.stringify([lines, outcomeOf(before), outcomeOf(after), differs]), way = ways.get(k) ?? ways.set(k, { lines, calls: 0, one }).get(k), rank = (x) => [!x.own, x.types_forbid, x.part !== false, x.call.length];
      way.calls++;
      const [now, best] = [rank(one), rank(way.one)], at = now.findIndex((x, j) => x !== best[j]);
      if (at >= 0 && now[at] < best[at]) way.one = one;
    }
    const side = (s) => (f[s] ? { from: f[s].from[0], to: f[s].to[0], changed: f[s].lines, never_ran: f[s].lines.filter((l) => ![...ways.values()].some((w) => w.lines[s === 'base' ? 'before' : 'after']?.includes(l))) } : null);
    return { file: f.file, name: f.name, state: f.state, before: side('base'), after: side('head'), ways: [...ways.values()].map(({ one, ...w }) => ({ ...w, ...one })) };
  }), ...differences.filter((d) => ['link', 'load', 'sequence'].includes(d.kind)).map(({ kind, file, line, name, call, base, head, where }) => ({ kind, file, line, name, call, base, head, where }))];
}

/** One row for each changed function, from what observeCalls saw. */
export function rowsOf({ functions = [], places = {}, plan = [], differences = [], refused = null }) {
  const calls = callsOf(plan);
  return functions.map((f, n) => {
    const inputs = cameTo(calls, places, n);
    const there = inputs.filter((x) => x.base || x.head), both = inputs.filter((x) => x.base && x.head);
    // Which changed lines ran, by inputs that came to it on both sides (to a new one: on its only side).
    const used = both.length ? both : there, lines = Object.fromEntries(['base', 'head'].filter((side) => f[side]?.lines.length).map((side) => { const ran = new Set(used.flatMap((x) => x[side] ?? [])); return [side === 'base' ? 'before' : 'after', { ran: f[side].lines.filter((l) => ran.has(l)), not: f[side].lines.filter((l) => !ran.has(l)) }]; })), sides = Object.values(lines);
    // The exported functions of its file that lead to it, by the names they use.
    const own = plan.find((p) => p.path === f.file), at = [...(own?.scan?.callables.values() ?? [])].filter((c) => c.range[0] <= f.line && f.line <= c.range[1]).sort((a, b) => (a.range[1] - a.range[0]) - (b.range[1] - b.range[0]))[0];
    const name = at?.id.split('#').at(-1), ways = calls.filter((c) => c.file === f.file && at && (c.entry.id === at.id || reads(c.scan, c.entry.id, name))), tried = inputs.filter((x) => ways.includes(x.c));
    const load = ways.map((c) => c.seen?.head.load ?? c.seen?.base.load).find(Boolean) ?? calls.filter((c) => c.file === f.file).map((c) => c.seen?.head.load).find(Boolean);
    const reason = both.length ? null
      : refused ? refused
      : f.state === 'gone' ? 'taken out by the change'
      : there.length ? (f.state === 'new' ? 'new, runs as it is now' : `came to it only ${there[0].head ? 'after' : 'before'} the change`)
      : load ? 'its file does not load'
      : !ways.length ? 'no exported function of its file leads to it'
      : !tried.length ? 'nothing to call it with'
      : tried.every((x) => !x.result) ? 'the call never ended'
      : 'called, but no input came to it';
    const differ = both.some((x) => x.c.differ?.includes(x.i)) || differences.some((d) => d.kind === 'sequence' && d.file === f.file && ways.some((c) => d.entry === [...c.entry.path, c.entry.method].filter(Boolean).join('.')));
    return {
      file: f.file, name: f.name, line: f.line, language: languageOf(f.file), state: f.state,
      ran: both.length ? 'both' : there.length ? (there[0].head ? 'after' : 'before') : 'no', reason,
      changed_lines_ran: !sides.some((s) => s.ran.length) ? 'none' : sides.some((s) => s.not.length) ? 'some' : 'all', changed_lines: lines, ended: both.some((x) => x.result?.ok), differs: differ, differs_only_where_the_types_forbid: !differ && both.some((x) => x.c.unfit?.includes(x.i)),
      called_through: [...new Set(ways.map((c) => c.name))], inputs: count(tried.map((x) => x.from)), came: count(there.map((x) => x.from)),
      stand_ins: [...new Set(ways.flatMap((c) => c.seen?.head.stoodIn ?? []))], ...(load ? { load: said(load) } : {}),
      errors: Object.entries(count(tried.filter((x) => x.result?.error).map((x) => said(x.result.error)))).slice(0, 4).map(([text, times]) => ({ text, times })),
    };
  });
}

/** The sums over rows. */
export const sumsOf = (rows) => ({
  functions: rows.length, ran_on_both_sides_with_changed_lines: count(rows.filter((r) => r.ran === 'both').map((r) => r.changed_lines_ran)), changed_lines_after: rows.reduce((n, r) => n + (r.changed_lines.after?.ran.length ?? 0) + (r.changed_lines.after?.not.length ?? 0), 0), of_these_ran_in_a_function_that_ran_on_both_sides: rows.filter((r) => r.ran === 'both').reduce((n, r) => n + (r.changed_lines.after?.ran.length ?? 0), 0), by_state: count(rows.map((r) => r.state)), ran_on_both_sides: rows.filter((r) => r.ran === 'both').length,
  of_these_ended_without_an_error: rows.filter((r) => r.ran === 'both' && r.ended).length,
  an_input_came_to_it: rows.filter((r) => r.ran !== 'no').length, differ: rows.filter((r) => r.differs).length, differ_only_where_the_types_forbid: rows.filter((r) => r.differs_only_where_the_types_forbid).length, why_not_on_both: count(rows.map((r) => r.reason).filter(Boolean)),
});

/** Milliseconds for the same calls, asked and not asked where they came to; in turns, so that neither always goes first. */
async function costOf({ plan, places }, root) {
  const ms = { asked: 0, not_asked: 0 }, calls = plan.flatMap((f) => f.calls.filter((c) => c.seen?.head.results.length && !c.seen.head.results.some((r) => r?.timeout)).map((c) => ({ f, c })));
  for (const { f, c } of calls) for (const how of ['asked', 'not_asked', 'not_asked', 'asked']) {
    const t0 = performance.now();
    await runSide({ lang: f.lang, root, home: root, file: f.path, ...(how === 'asked' ? { places: places.head } : {}), calls: [{ path: c.entry.path, ...(c.entry.method ? { method: c.entry.method } : {}), inputs: c.inputs.map((x) => encode(x.args)) }] });
    ms[how] += (performance.now() - t0) / 2;
  }
  return { calls: calls.length, inputs: calls.reduce((n, { c }) => n + c.inputs.length, 0), ms_asked: Math.round(ms.asked), ms_not_asked: Math.round(ms.not_asked) };
}

async function main([id, to = 'out', cost]) {
  const { repo, changes: list } = JSON.parse(readFileSync(new URL('./calls-count.json', import.meta.url), 'utf8')), one = list.find((c) => c.id === id), out = resolve(to), t0 = Date.now();
  if (!one) throw new Error(`no change ${id}; there are ${list.map((c) => c.id).join(', ')}`);
  mkdirSync(out, { recursive: true });
  // (Not in the temp folder: called code may write there.)
  const root = join(mkdtempSync(join(homedir(), 'wrkr-count-')), 'project');
  const run = (command, args, cwd) => { const r = spawnSync(command, args, { cwd, encoding: 'utf8', maxBuffer: 1 << 28, shell: process.platform === 'win32' && command === 'npm' }); if (r.status !== 0) throw new Error(`${command} ${args.join(' ')}: ${(r.stderr || r.stdout || String(r.error)).trim().slice(-600)}`); return r.stdout; };
  run('git', ['clone', '-q', '--filter=blob:none', '--no-checkout', repo, root]);
  run('git', ['checkout', '-q', '--detach', one.head], root);
  // As its own people install it; where a script of a package fails, without the scripts.
  const install = (dir) => {
    for (const more of [[], ['--ignore-scripts']]) {
      const args = ['ci', '--legacy-peer-deps', '--no-audit', '--no-fund', ...more];
      try { run('npm', args, dir); return `npm ${args.join(' ')}`; } catch (e) { writeFileSync(join(out, `${id}-install.log`), `${dir}\n${e.message}\n\n`, { flag: 'a' }); }
    }
    return null;
  };
  const sums = { change: id, node: process.version, node_of_the_project: (() => { try { return readFileSync(join(root, '.nvmrc'), 'utf8').trim(); } catch { return null; } })(), installed: { after: install(root), before: 'as after' } };
  const change = changes(root, one.base);
  let observed = {};
  if (sums.installed.after) observed = await observeCalls({ root, change, fresh: true, maxFiles: Infinity, maxEntries: Infinity, log: (m) => console.error(m), checkout: (r, sha, dir, o) => checkoutBase(r, sha, dir, { ...o, install: () => { sums.installed.before = install(dir); return sums.installed.before ? 0 : 1; } }) });
  // (Without its packages the functions are still counted.)
  if (!observed.functions) { const ts = loadTypescript(); observed.inFunctions = change.files.filter((f) => f.status !== 'D' && isCallable(f.path)).map((f) => ({ path: f.path, ...changedFunctions(ts, root, change, f.path) })); observed.functions = observed.inFunctions.flatMap((f) => f.functions); }
  if (!sums.installed.after || !sums.installed.before) observed.refused = 'the project does not install';
  const rows = rowsOf(observed);
  // What was not looked at: files that are no code to call, and changed lines outside every function.
  Object.assign(sums, { files: change.files.length, files_not_read: count(change.files.filter((f) => f.status !== 'D' && !isCallable(f.path)).map((f) => (languageOf(f.path) ? 'a test, or not for calling' : f.path.split('.').at(-1)))), changed_lines_outside_functions: observed.inFunctions.reduce((n, f) => n + f.loose, 0), notes: observed.notes, whole_files_that_break: (observed.differences ?? []).filter((d) => d.kind === 'load' || d.kind === 'link').map((d) => `${d.file}: ${d.head}`) });
  if (cost && observed.plan) sums.cost = await costOf(observed, root);
  Object.assign(sums, sumsOf(rows), { seconds: Math.round((Date.now() - t0) / 1000) });
  writeFileSync(join(out, `${id}.jsonl`), rows.map((r) => `${JSON.stringify({ change: id, ...r })}\n`).join(''));
  writeFileSync(join(out, `${id}-seen.jsonl`), seenOf(observed, root).map((r) => `${JSON.stringify(r)}\n`).join(''));
  writeFileSync(join(out, `${id}-sums.json`), `${JSON.stringify(sums, null, 1)}\n`);
  console.log(JSON.stringify(sums, null, 1));
}
if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) await main(process.argv.slice(2));

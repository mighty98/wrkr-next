// What a more careful comparison of calls costs: how much of the test projects each state of the code compares whole, in part, or leaves open.
// usage: node cli/verify/bench/calls-cost.mjs <commit> <commit>...   (the projects are those the tests of the first one make; no AI judges)
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { checkoutBase, linkModules } from '../git.js';
import { languageOf } from '../../../engine/graph/index.mjs';

const root = resolve(import.meta.dirname, '../../..'), TESTS = ['calls', 'links', 'ends', 'run-calls'].map((n) => `cli/verify/drivers/${n}.test.mjs`);
// Keeps each project that the tests give to verifyCalls, as it is then.
const KEEP = `import { registerHooks } from 'node:module';
registerHooks({ load: (url, context, next) => (!url.endsWith('/drivers/run-calls.js') ? next(url, context) : { format: 'module', shortCircuit: true, source: \`
export * from '\${url}?own';
import { verifyCalls as own } from '\${url}?own';
import { cpSync, mkdtempSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
export async function verifyCalls(given) {
  const at = mkdtempSync(join(process.env.PROJECTS, 'p'));
  cpSync(given.root, join(at, 'root'), { recursive: true, verbatimSymlinks: true });
  writeFileSync(join(at, 'change.json'), JSON.stringify(given.change));
  return own(given);
}\` }) });
`;
// Asks one state about all of them.
const ASK = `import { appendFileSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
const [state, projects, out] = process.argv.slice(2), { verifyCalls } = await import(pathToFileURL(join(state, 'cli/verify/drivers/run-calls.js')).href);
for (const project of readdirSync(projects).sort()) {
  let said;
  try { said = { all: (await verifyCalls({ root: join(projects, project, 'root'), change: JSON.parse(readFileSync(join(projects, project, 'change.json'), 'utf8')) })).ends.all }; } catch (e) { said = { failed: e.message }; }
  appendFileSync(out, JSON.stringify({ project, ...said }) + '\\n');
}
process.exit(0);
`;
const ENDS = ['whole', 'in part', 'open', 'differs'];
const endOf = (x) => (x.differences ? 'differs' : x.end === 'same' ? (x.but ? 'in part' : 'whole') : 'open');
const reasonsOf = (x) => (endOf(x) === 'open' ? [x.why ?? x.end] : endOf(x) === 'in part' ? x.but : []).map((t) => String(t).replace(/\d+/g, 'N').replace(/\(.*\)/g, '(...)'));
/** What stood in its answers that nobody can read, by its kind. (The first four are told of each function. One in words has commas of its own.) */
const unreadIn = (x) => (x.but ?? []).flatMap((t) => /what cannot be read \((.*)\)$/.exec(t)?.[1].split(/, (?!which )/) ?? []);
const share = (n, of) => `${n} (${of ? Math.round((100 * n) / of) : 0}%)`;

const work = mkdtempSync(join(tmpdir(), 'wrkr-calls-cost-')), projects = join(work, 'projects'), states = [];
const node = (args, cwd, env = {}) => spawnSync(process.execPath, args, { cwd, stdio: ['ignore', 'ignore', 'inherit'], windowsHide: true, env: { ...process.env, ...env } });
try {
  mkdirSync(projects);
  writeFileSync(join(work, 'keep.mjs'), KEEP);
  writeFileSync(join(work, 'ask.mjs'), ASK);
  for (const [n, commit] of process.argv.slice(2).entries()) {
    const copy = checkoutBase(root, commit, join(work, `${n}`)), out = join(work, `${n}.jsonl`);
    try {
      linkModules(root, copy.dir);
      if (!n) for (const t of TESTS) node(['--import', pathToFileURL(join(work, 'keep.mjs')).href, t], copy.dir, { PROJECTS: projects });
      if (!n) console.log(`${readdirSync(projects).length} projects`);
      node([join(work, 'ask.mjs'), copy.dir, projects, out], copy.dir);
      const all = new Map(), failed = [];
      for (const r of (existsSync(out) ? readFileSync(out, 'utf8') : '').split('\n').filter(Boolean).map((l) => JSON.parse(l))) {
        if (r.failed) failed.push(r.failed);
        for (const x of r.all ?? []) if (x.end !== 'idle' && !['object', 'probe', 'names'].includes(x.kind)) all.set(JSON.stringify([r.project, x.kind, x.file, x.name]), x);
      }
      states.push({ commit, all, failed });
    } finally { copy.remove(); }
  }
} finally { rmSync(work, { recursive: true, force: true }); }

for (const [n, { commit, all, failed }] of states.entries()) {
  const things = [...all.values()], calls = things.reduce((sum, x) => sum + x.inputs, 0), reasons = new Map();
  console.log(`\n${commit}: ${things.length} changed functions, files and lines, ${calls} calls${failed.length ? `, and ${failed.length} projects it failed on: ${failed[0]}` : ''}`);
  for (const end of ENDS) { const of = things.filter((x) => endOf(x) === end); console.log(`  ${end.padEnd(8)} ${share(of.length, things.length).padEnd(12)} calls ${share(of.reduce((sum, x) => sum + x.inputs, 0), calls)}`); }
  const why = (list) => { reasons.clear(); for (const x of list) for (const r of new Set(reasonsOf(x))) reasons.set(r, (reasons.get(r) ?? 0) + 1); return [...reasons].sort((a, b) => b[1] - a[1]).slice(0, 6).map(([r, k]) => `    ${String(k).padStart(4)}  ${r}`).join('\n'); };
  console.log(`  why, most often:\n${why(things)}`);
  const spoken = new Map();
  for (const [k, x] of all) { const lang = languageOf(x.file); if (!spoken.has(lang)) spoken.set(lang, { projects: new Set(), run: new Set(), things: 0, called: 0 }); const l = spoken.get(lang), [project] = JSON.parse(k); l.projects.add(project); l.things++; if (x.inputs) { l.run.add(project); l.called++; } }
  console.log(`  called, by language:\n${[...spoken].map(([lang, l]) => `    ${String(lang).padEnd(8)} ${l.run.size} of ${l.projects.size} projects, ${l.called} of ${l.things} changed things`).join('\n')}`);
  const kept = Map.groupBy([...all].flatMap(([k, x]) => [...new Set([...JSON.stringify(x).matchAll(/([\w.]+) can connect to other computers/g)].map((m) => m[1]))].map((name) => ({ name, project: JSON.parse(k)[0] }))), (x) => x.name);
  console.log(`  projects of a library in C that is not loaded, as it can connect: ${[...kept].map(([name, x]) => `${name} ${new Set(x.map((y) => y.project)).size}`).join(', ') || 'none'}`);
  const unread = Map.groupBy([...all].flatMap(([k, x]) => unreadIn(x).map((kind) => ({ lang: languageOf(x.file), kind, at: `${x.name} in ${JSON.parse(k)[0]}/${x.file}` }))), (x) => `${String(x.lang).padEnd(8)} ${x.kind}`);
  console.log(`  what could not be read, by language and kind, with two examples:\n${[...unread].sort((a, b) => b[1].length - a[1].length).map(([kind, of]) => `    ${String(of.length).padStart(4)}  ${kind}: ${of.slice(0, 2).map((x) => x.at).join('; ')}`).join('\n') || '    nothing'}`);
  if (!n) continue;
  const less = [...all].filter(([k, x]) => ['in part', 'open'].includes(endOf(x)) && states[n - 1].all.has(k) && endOf(states[n - 1].all.get(k)) === 'whole').map(([, x]) => x);
  console.log(`  whole in ${states[n - 1].commit} and not any more: ${less.length}\n${why(less)}`);
}

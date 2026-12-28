// Which of the places a commit changes do the project's own tests come to? Asked twice: of the graph, which reads the code, and (Python, Go,
// JavaScript) of the tests themselves, which are run with the language's own way to say which lines ran.
// It runs the tests of other people without any guard: only calls-real.mjs starts it, on a machine that is thrown away afterwards.
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, readdirSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { languageOf } from '../../../engine/graph/index.mjs';
import { WORKTREE, openProject, oursOf, testsOf } from '../../../engine/graph/project.mjs';
import { changes } from '../git.js';
import { changedLines } from '../ran.js';

// Minutes for all the tests of one language.
const MINUTES = 10;
const text = (p) => { try { return readFileSync(p, 'utf8'); } catch { return null; } };

/** The changed places of a commit: [{ path, name (null: outside every function), line, lines, from, to, test: the nearest test the graph finds, or null }]. */
async function placesOf(root, base) {
  const change = changes(root, base), ours = oursOf(root, WORKTREE), tests = testsOf(root, WORKTREE), out = [];
  const files = change.files.filter((f) => f.status !== 'A' && f.status !== 'D' && languageOf(f.path) && !tests.is(f.path) && !ours.not(f.path, text(join(root, f.path)))), at = changedLines(root, base, files);
  if (!files.length) return out;
  const graph = await openProject(root), defs = Map.groupBy(graph.defs.filter((d) => d.kind === 'function'), (d) => d.path);
  for (const { path } of files) {
    const by = new Map();
    for (const n of at.get(path).head) {
      const inside = (defs.get(path) ?? []).filter((d) => d.start <= n && n <= d.end).sort((a, b) => a.end - a.start - (b.end - b.start))[0] ?? null;
      by.set(inside, [...by.get(inside) ?? [], n]);
    }
    const all = text(join(root, path)).split('\n');
    for (const [d, lines] of by) {
      if (!d && !lines.some((n) => all[n - 1]?.trim())) continue;
      out.push({ path, name: d?.name ?? null, line: lines[0], lines, from: d?.start ?? null, to: d?.end ?? null, test: d && testOf(graph, d, tests) });
    }
  }
  return out;
}

/** The nearest test that leads to a function, by who uses whom. */
function testOf(graph, def, tests) {
  const until = Date.now() + 20_000, by = new Map(graph.defs.map((d) => [`${d.path} ${d.name}`, d])), seen = new Set([def]);
  for (const d of seen) {
    if (Date.now() > until) return null;
    const { refs, unseen } = graph.users(d, { ms: 2000 });
    for (const { from } of [...refs, ...unseen]) {
      if (tests.is(from.path)) return `${from.path} ${from.name ?? ''}`.trim();
      const next = by.get(`${from.path} ${from.name}`);
      if (next) seen.add(next);
    }
  }
  return null;
}

/** What ran: { said: how it went, came(place): did a test come into it (null: not known), line(place): did one run a changed line }. */
const sh = (command, cwd, env = {}) => {
  const from = Date.now(), r = spawnSync(command, { cwd, shell: true, encoding: 'utf8', timeout: MINUTES * 60_000, killSignal: 'SIGKILL', maxBuffer: 1 << 28, env: { ...process.env, CI: '1', ...env } });
  const said = `${r.stdout ?? ''}\n${r.stderr ?? ''}`.trim().split('\n').filter((l) => l.trim()).slice(-3).join(' | ').slice(-400);
  return { command, code: r.status, took: Math.round((Date.now() - from) / 1000), said: r.error?.code === 'ETIMEDOUT' ? `not done in ${MINUTES} minutes` : said };
};
const ranOf = (lines) => ({
  came: (p) => (p.name ? [...lines.get(p.path) ?? []].some((n) => p.from <= n && n <= p.to) : null),
  line: (p) => p.lines.some((n) => lines.get(p.path)?.has(n)),
});
const add = (lines, path, from, to = from) => { if (!lines.has(path)) lines.set(path, new Set()); for (let n = from; n <= to; n++) lines.get(path).add(n); };

const PYTHON = `import os, sys
root, out, says = os.environ['WRKR_ROOT'] + os.sep, open(os.environ['WRKR_LINES'], 'a', 1), sys.monitoring
def line(code, n):
    f = os.path.realpath(code.co_filename)
    if f.startswith(root) and 'site-packages' not in f and code.co_flags & 2:
        out.write('%s\\t%d\\n' % (f[len(root):], n))
    return says.DISABLE
says.use_tool_id(4, 'wrkr')
says.register_callback(4, says.events.LINE, line)
says.set_events(4, says.events.LINE)
`;
const RUN = {
  python(root, at) {
    const python = join(root, process.platform === 'win32' ? '.venv/Scripts/python.exe' : '.venv/bin/python'), log = join(at, 'lines');
    if (!existsSync(python)) return { how: [{ command: 'python', said: 'its libraries were not installed' }] };
    const asked = readdirSync(root).filter((f) => /requirements.*\.txt$/.test(f) && f !== 'requirements.txt'), how = [sh(`${python} -m pip install -q pytest`, root), ...asked.map((f) => sh(`${python} -m pip install -q -r ${f}`, root))].filter((x) => x.code !== 0);
    writeFileSync(join(at, 'sitecustomize.py'), PYTHON);
    writeFileSync(log, '');
    how.push(sh(`${python} -m pytest -q`, root, { PYTHONPATH: at, WRKR_ROOT: realpathSync(root), WRKR_LINES: log }));
    const lines = new Map();
    for (const l of readFileSync(log, 'utf8').split('\n').filter(Boolean)) { const [p, n] = l.split('\t'); add(lines, p, Number(n)); }
    return { how, ...ranOf(lines) };
  },
  go(root, at, places) {
    const lines = new Map(), how = [], mods = new Set(places.map((p) => { let d = resolve(root, p.path, '..'); while (d.startsWith(resolve(root)) && !existsSync(join(d, 'go.mod'))) d = resolve(d, '..'); return d; }).filter((d) => existsSync(join(d, 'go.mod'))));
    for (const [i, dir] of [...mods].entries()) {
      const log = join(at, `go${i}`), mod = /^module\s+"?([^\s"]+)/m.exec(text(join(dir, 'go.mod')))?.[1];
      how.push(sh(`go test -count=1 -timeout ${MINUTES - 1}m -coverpkg=./... -coverprofile=${log} ./...`, dir));
      for (const l of (text(log) ?? '').split('\n')) { const m = /^(.+):(\d+)\.\d+,(\d+)\.\d+ \d+ (\d+)$/.exec(l); if (m && m[4] !== '0') add(lines, relative(root, join(dir, m[1].slice(mod.length + 1))), Number(m[2]), Number(m[3])); }
    }
    return { how, ...ranOf(lines) };
  },
  ecma(root, at) {
    const about = JSON.parse(text(join(root, 'package.json')) ?? '{}'), all = { ...about.dependencies, ...about.devDependencies };
    if (!about.scripts?.test) return { how: [{ command: 'npm test', said: 'the project names no command for its tests' }] };
    if (all.jest || all['react-scripts'] || about.jest) {
      const how = [sh(`npm test -- --coverage --coverageReporters=json --coverageDirectory=${at}`, root)], lines = new Map(), cover = JSON.parse(text(join(at, 'coverage-final.json')) ?? '{}');
      for (const [file, c] of Object.entries(cover)) for (const [id, n] of Object.entries(c.s)) if (n) add(lines, relative(realpathSync(root), file), c.statementMap[id].start.line, c.statementMap[id].start.line);
      // (A statement in a function that is written on one line with it is there too; what only runs when the file is loaded is no visit.)
      const fns = Object.entries(cover).flatMap(([file, c]) => Object.entries(c.f).filter(([, n]) => n).map(([id]) => ({ path: relative(realpathSync(root), file), at: c.fnMap[id].loc.start.line })));
      return { how, line: ranOf(lines).line, came: (p) => (p.name ? fns.some((f) => f.path === p.path && p.from <= f.at && f.at <= p.to) : null) };
    }
    const how = [sh('npm test', root, { NODE_V8_COVERAGE: at })], fns = new Set();
    for (const f of readdirSync(at).filter((x) => x.endsWith('.json'))) for (const s of JSON.parse(text(join(at, f))).result ?? []) for (const x of s.functions) if (x.functionName && x.ranges[0].count) fns.add(`${relative(realpathSync.native(root), s.url.startsWith('file:') ? fileURLToPath(s.url) : s.url).replaceAll('\\', '/')} ${x.functionName}`);
    // (By their names: the lines are those of the code as the tool wrote it.)
    return { how, line: () => null, came: (p) => (p.name ? fns.has(`${p.path} ${p.name.split('.').pop()}`) : null) };
  },
};

/** One line for each changed place, and how many there are of each kind. */
export function tell(rows, thingsOf) {
  const counts = new Map();
  console.log('\nwhat the commits change, why it is not compared, and whether a test comes to it (graph | run):');
  for (const r of rows.filter((x) => x.tests?.failed || x.tests?.places?.length)) {
    console.log(`\n${r.project} ${r.commit.slice(0, 10)}${r.tests.failed ? ` FAILED: ${r.tests.failed}` : ''}`);
    for (const [lang, how] of Object.entries(r.tests.how ?? {})) for (const h of how) console.log(`  ${lang}: ${h.command.replace(/\S*\/(?=\.venv)/, '').slice(0, 80)}: ended with ${h.code ?? '?'} after ${h.took ?? 0} s: ${h.said}`);
    const things = thingsOf(r.all);
    for (const p of r.tests.places ?? []) {
      const of = things.filter((x) => x.file === p.path), it = of.find((x) => p.name && (x.name === p.name || x.name.split(/[.#]/).pop().replace(/\(\)$/, '') === p.name.split('.').pop())) ?? of.find((x) => x.name === `${p.path}:${p.line}`) ?? of.find((x) => x.kind === 'file'), lang = languageOf(p.path);
      const why = !it ? 'not told by name' : it.differences ? 'differs' : it.end === 'same' ? 'compared' : it.why, c = counts.get(lang) ?? counts.set(lang, { all: 0, compared: 0, graph: 0, known: 0, ran: 0, line: 0 }).get(lang), known = p.came !== null && p.came !== undefined;
      c.all++; c.compared += Number(['differs', 'compared'].includes(why)); c.graph += Number(!!p.test); c.known += Number(known || p.ran === true); c.ran += Number(!!p.came || !!p.ran); c.line += Number(!!p.ran);
      console.log(`  ${p.path}:${p.line} ${p.name ?? '(outside every function)'} | ${String(why).slice(0, 70)}${it?.detail ? `: ${String(it.detail).slice(0, 60)}` : ''} | ${p.test ?? 'none'} | ${known ? (p.came ? 'comes to it' : 'does not') : p.ran ? 'comes to the line' : 'not known'}${p.ran ? ', runs a changed line' : ''}`);
    }
  }
  for (const [lang, c] of counts) console.log(`\n${lang}: ${c.all} changed places, ${c.compared} compared today; the graph finds a test for ${c.graph}; the tests came to ${c.ran}, and to a changed line of ${c.line}`);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  if (process.env.WRKR_THROWN_AWAY !== '1') { console.error('This runs the tests of other people. Only on a machine that is thrown away afterwards: WRKR_THROWN_AWAY=1'); process.exit(2); }
  const [root, base] = process.argv.slice(2), places = await placesOf(root, base), how = {};
  for (const [lang, of] of Map.groupBy(places, (p) => languageOf(p.path))) {
    if (!RUN[lang]) continue;
    const at = mkdtempSync(join(tmpdir(), 'wrkr-tests-'));
    const r = RUN[lang](root, at, of);
    how[lang] = r.how;
    if (r.came) for (const p of of) Object.assign(p, { came: r.came(p), ran: r.line(p) });
  }
  if (process.send) process.send({ places, how }, () => process.exit(0)); else console.log(JSON.stringify({ places, how }, null, 1));
}

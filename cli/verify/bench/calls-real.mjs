// What the check of calls does on real changes: of real projects, one commit after the other, how much it compares whole, in part, leaves open,
// or finds to differ, by language. No AI judges, so what differs may well be what the commit wanted.
// It installs and runs the code of these projects: only on a machine that is thrown away afterwards, with WRKR_THROWN_AWAY=1.
// usage: WRKR_THROWN_AWAY=1 node cli/verify/bench/calls-real.mjs <list> [<file for all answers, .jsonl>] [<minutes> [tests]]
// The list has one project per line: the address of its repository, the newest commit (its full name), how many. Taken are so many commits of the
// line that leads there, each against the one before it, from the newest back, and none is left out. After so many minutes (300) no other is begun.
// With `tests` at the end it also runs the project's own tests and tells which changed places they come to (calls-tests.mjs).
import { spawn, spawnSync } from 'node:child_process';
import { appendFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { languageOf } from '../../../engine/graph/index.mjs';
import { jobsOf } from '../drivers/ci.js';

// ---- how the ends of a check are counted (calls-cost.mjs too) ----
export const ENDS = ['whole', 'in part', 'open', 'differs'];
export const endOf = (x) => (x.differences ? 'differs' : x.end === 'same' ? (x.but ? 'in part' : 'whole') : 'open');
const reasonsOf = (x) => (endOf(x) === 'open' ? [x.why ?? x.end] : endOf(x) === 'in part' ? x.but : []).map((t) => String(t).replace(/\d+/g, 'N').replace(/\(.*\)/g, '(...)'));
/** What stood in its answers that nobody can read, by its kind. (The first four are told of each function. One in words has commas of its own.) */
const unreadIn = (x) => (x.but ?? []).flatMap((t) => /what cannot be read \((.*)\)$/.exec(t)?.[1].split(/, (?!which )/) ?? []);
export const share = (n, of) => `${n} (${of ? Math.round((100 * n) / of) : 0}%)`;
/** What the check says of each changed thing, without what stands there for something else. */
export const thingsOf = (all) => (all ?? []).filter((x) => x.end !== 'idle' && !['object', 'probe', 'names'].includes(x.kind));
const most = (kinds, n) => [...kinds].sort((a, b) => b[1].length - a[1].length).slice(0, n);
/** Why they are not whole, the most frequent first. */
export const why = (things, n = 6) => most(Map.groupBy(things.flatMap((x) => [...new Set(reasonsOf(x))]), (r) => r), n).map(([r, of]) => `    ${String(of.length).padStart(4)}  ${r}`).join('\n');
/** What could not be read, by kind, with two examples each; `at(x)`: where a thing stands. */
export const unread = (things, at, n = Infinity) => most(Map.groupBy(things.flatMap((x) => unreadIn(x).map((kind) => ({ kind, x }))), (u) => `${String(languageOf(u.x.file)).padEnd(8)} ${u.kind}`), n)
  .map(([kind, of]) => `    ${String(of.length).padStart(4)}  ${kind}: ${of.slice(0, 2).map((u) => `${u.x.name} in ${at(u.x)}`).join('; ')}`).join('\n') || '    nothing';

// ---- one commit, in a program of its own ----
async function one(root, base) {
  const [{ changes }, { verifyCalls }] = await Promise.all([import('../git.js'), import('../drivers/run-calls.js')]);
  const { ends, notes } = await verifyCalls({ root, change: changes(root, base) });
  process.send({ all: ends.all, notes }, () => process.exit(0));
}

// ---- installing, as the files of the project say ----
const windows = process.platform === 'win32';
/** The commands that install what lies at the top of a project: [[what they were made for: its files' content], command, arguments]. The ones for Java fetch what the check asks its build for (guest-java.js). */
async function installs(root) {
  const { installCommand } = await import('../git.js'), has = (f) => existsSync(join(root, f)), out = [], add = (files, ...lines) => out.push({ of: files.filter(has).map((f) => readFileSync(join(root, f), 'latin1')).join('\0'), lines });
  const js = installCommand(root), python = windows ? '.venv/Scripts/python.exe' : '.venv/bin/python';
  if (js) add(['package.json', 'package-lock.json', 'npm-shrinkwrap.json', 'pnpm-lock.yaml', 'yarn.lock', 'bun.lockb', 'bun.lock'], js);
  const own = has('pyproject.toml') || has('setup.py'), asked = has('requirements.txt') ? '-r requirements.txt' : '';
  const pip = `${resolve(root, python)} -m pip install -q`, flows = join('.github', 'workflows'), checks = has(flows) ? readdirSync(join(root, flows)).map((f) => join(flows, f)) : [];
  if (own || asked) add(['pyproject.toml', 'setup.py', 'setup.cfg', 'requirements.txt', ...checks], `${windows ? 'python' : 'python3'} -m venv --clear .venv`, `${pip} ${asked} ${own ? '-e .' : ''}`, `${pip} pytest`, asItsChecksDo);
  if (has('composer.json')) add(['composer.json', 'composer.lock'], 'composer install --no-interaction --quiet');
  if (has('go.mod')) add(['go.mod', 'go.sum'], 'go mod download');
  const tool = (own, name) => (has(own) ? `sh ${own}` : name);
  if (has('pom.xml')) add(['pom.xml'], `${tool('mvnw', 'mvn')} -q -B dependency:build-classpath`);
  else if (has('build.gradle') || has('build.gradle.kts')) add(['build.gradle', 'build.gradle.kts', 'settings.gradle', 'settings.gradle.kts', 'gradle.properties', 'gradle/libs.versions.toml'], `${tool('gradlew', 'gradle')} -q classes`);
  return out;
}

// What pip is asked for, for each extra of the project that is installed from here, and each group.
const SETTINGS = `
import importlib.metadata, json, os, tomllib
asked = []
for d in importlib.metadata.distributions():
    if '"dir_info"' in (d.read_text('direct_url.json') or ''):
        asked += [['-e', '.[' + x + ']'] for x in d.metadata.get_all('Provides-Extra') or []]
if os.path.exists('pyproject.toml'):
    with open('pyproject.toml', 'rb') as f:
        asked += [['--group', x] for x in tomllib.load(f).get('dependency-groups', {})]
print(json.dumps(asked))
`;
/**
 * What the project's people have to run its tests: its own checks install that. Each job is done as it stands, in the project's environment, up to where
 * it starts pytest, and no further: a plugin says so and ends it. (A tool the shell does not find is installed by the name the project gives it.) Returns what came of it.
 */
async function asItsChecksDo(root) {
  const at = mkdtempSync(join(tmpdir(), 'wrkr-checks-')), log = join(at, 'seen'), home = join(root, '.venv'), said = [];
  writeFileSync(join(at, 'wrkr_seen.py'), `import sys\ndef pytest_configure(config):\n    import pytest\n    open(${JSON.stringify(log)}, 'a').write(sys.prefix + chr(10))\n    pytest.exit('seen', returncode=0)\n`);
  try {
    for (const job of jobsOf(root)) {
      const ways = new Set();
      for (const { run: line, dir, env } of job.steps) {
        if (line === null) continue;
        const again = () => run('bash', ['-e', '-c', line], { cwd: resolve(root, dir), minutes: 5, env: { ...env, CI: 'true', GITHUB_ENV: join(at, 'env'), GITHUB_OUTPUT: join(at, 'output'), GITHUB_PATH: join(at, 'path'), GITHUB_STEP_SUMMARY: join(at, 'summary'), VIRTUAL_ENV: home, PATH: `${join(home, 'bin')}:${process.env.PATH}`, PYTHONPATH: at, PYTEST_PLUGINS: 'wrkr_seen' } });
        let r = await again();
        for (let gone; r.code === 127 && (gone = /(?:^|\s)([\w.-]+): (?:command )?not found/m.exec(r.said)?.[1]) && !ways.has(gone);) { ways.add(gone); await run(join(home, 'bin', 'python'), ['-m', 'pip', 'install', '-q', gone], { cwd: root, minutes: 5 }); r = await again(); }
        if (existsSync(log)) {
          const from = readFileSync(log, 'utf8').split('\n')[0];
          // (A tool may have made an environment of its own for them.)
          if (resolve(from) !== resolve(home) && resolve(from).startsWith(resolve(root))) { rmSync(home, { recursive: true, force: true }); cpSync(from, home, { recursive: true, verbatimSymlinks: true }); }
          return `as ${job.name} does`;
        }
        if (r.code !== 0) { said.push(`${job.name}: ${line.trim().split('\n')[0].slice(0, 80)} ended with ${r.code}: ${r.said.trim().split('\n').at(-1)?.slice(0, 160)}`); break; }
      }
    }
    // (Then what its settings name: all its extras and groups, as none of them says that it is the one for tests.)
    const python = join(home, 'bin', 'python'), named = await run(python, ['-c', SETTINGS], { cwd: root, minutes: 1 }), without = [];
    for (const asked of named.code === 0 ? JSON.parse(named.said) : []) if ((await run(python, ['-m', 'pip', 'install', '-q', ...asked], { cwd: root, minutes: 5 })).code !== 0) without.push(asked.at(-1));
    return `as its settings say${without.length ? `, without ${without.join(', ')}` : ''}: none of its checks starts pytest where we see it${said.length ? ` (${said.slice(0, 3).join('; ')})` : ''}`;
  } finally { rmSync(at, { recursive: true, force: true }); }
}

const seconds = (since) => Math.round((Date.now() - since) / 1000);
const git = (cwd, ...args) => { const r = spawnSync('git', args, { cwd, encoding: 'utf8', maxBuffer: 1 << 28 }); if (r.status !== 0) throw new Error(`git ${args[0]}: ${(r.stderr || r.error?.message || '').trim().split('\n').pop()}`); return r.stdout.trim(); };
/** Runs a program to its end, or for so many minutes: { sent (what it answered), code, late, said }. With all it started: it has a group of its own. */
const run = (command, args, { cwd, minutes, shell = false, env = {} }) => new Promise((done) => {
  const child = spawn(command, args, { cwd, shell, detached: !windows, stdio: ['ignore', 'pipe', 'pipe', ...(shell ? [] : ['ipc'])], env: { ...process.env, ...env } });
  let said = '', sent = null, late = false;
  const over = setTimeout(() => { late = true; try { if (windows) child.kill(); else process.kill(-child.pid, 'SIGKILL'); } catch { /* it has ended */ } }, minutes * 60_000);
  for (const s of [child.stdout, child.stderr]) s.on('data', (c) => { said = (said + c).slice(-2000); });
  child.on('message', (m) => { sent = m; });
  child.on('error', (e) => { said += e.message; });
  child.on('close', (code) => { clearTimeout(over); done({ sent, code, late, said }); });
});
// Minutes for one commit, and for one command that installs.
const COMMIT = 20, INSTALL = 15;

async function all(list, answers, minutes, tests) {
  const begun = Date.now(), rows = [], work = mkdtempSync(join(tmpdir(), 'wrkr-real-')), left = [];
  const projects = readFileSync(list, 'utf8').split('\n').map((l) => l.replace(/#.*/, '').trim()).filter(Boolean).map((l) => { const [url, newest, n] = l.split(/\s+/); if (!/^[0-9a-f]{40}$/.test(newest ?? '') || !(n > 0)) throw new Error(`the list has a line without a commit or a number: ${l}`); return { url, newest, n: Number(n) }; });
  if (answers) mkdirSync(resolve(answers, '..'), { recursive: true });
  try {
    for (const { url, newest, n } of projects) {
      const name = url.replace(/(\.git)?\/*$/, '').split('/').slice(-2).join('/'), root = join(work, name.replace('/', '-')), add = (row) => {
        rows.push(row);
        if (answers) appendFileSync(answers, `${JSON.stringify(row)}\n`);
        const things = thingsOf(row.all);
        console.log(`${name} ${row.commit?.slice(0, 10) ?? ''} ${row.failed ? `FAILED: ${row.failed}` : ENDS.map((e) => `${e} ${things.filter((x) => endOf(x) === e).length}`).join(', ')}${row.took ? `, ${row.took} s` : ''}${row.notInstalled ? `, not installed: ${row.notInstalled}` : ''}`);
      };
      let commits;
      try {
        git(work, 'clone', '-q', url, root);
        writeFileSync(join(root, '.git', 'info', 'exclude'), 'node_modules/\n.venv/\nvendor/\n');
        commits = git(root, 'log', '--first-parent', '--format=%H %cI', '-n', String(n + 1), newest).split('\n').map((l) => l.split(' '));
      } catch (e) { add({ project: name, failed: e.message }); continue; }
      const installed = new Map();
      for (const [i, [commit, date]] of commits.slice(0, n).entries()) {
        const base = commits[i + 1]?.[0];
        if (!base) break;   // (the first commit of the project has none before it)
        if (seconds(begun) > minutes * 60) { left.push(`${name} ${commit.slice(0, 10)}`); continue; }
        const row = { project: name, commit, date };
        try {
          git(root, 'checkout', '-q', '-f', '--detach', commit);
          git(root, 'clean', '-q', '-f', '-d');
          const before = Date.now(), wrong = [];
          for (const { of, lines } of await installs(root)) {
            if (installed.get(lines[0])?.of !== of) {
              let no = null;
              for (const line of lines) { if (typeof line === 'function') { row.checks = await line(root); console.log(`  ${name} ${commit.slice(0, 10)}: its tests are installed ${row.checks}`); continue; } const r = await run(line, [], { cwd: root, minutes: INSTALL, shell: true }); if (r.code !== 0) { no = `${line.split(' ').slice(0, 3).join(' ')} ${r.late ? `was not done in ${INSTALL} minutes` : `ended with ${r.code}: ${r.said.trim().split('\n').pop().slice(0, 200)}`}`; break; } }
              installed.set(lines[0], { of, no });
            }
            if (installed.get(lines[0]).no) wrong.push(installed.get(lines[0]).no);
          }
          git(root, 'checkout', '-q', '-f', '--detach', commit);   // (an installation may write into a file of the project)
          // (And what it leaves beside them is no part of the change.)
          appendFileSync(join(root, '.git', 'info', 'exclude'), git(root, 'ls-files', '--others', '--exclude-standard', '--directory').split('\n').filter(Boolean).map((f) => `/${f}\n`).join(''));
          row.installing = seconds(before);
          if (wrong.length) row.notInstalled = wrong.join('; ');
          const since = Date.now(), r = await run(process.execPath, [fileURLToPath(import.meta.url), '--one', root, base], { minutes: COMMIT });
          row.took = seconds(since);
          if (r.sent) Object.assign(row, r.sent); else row.failed = r.late ? `it was not done in ${COMMIT} minutes` : `it ended with ${r.code}: ${r.said.trim().split('\n').slice(-3).join(' | ').slice(0, 400)}`;
          if (tests) {
            const t = await run(process.execPath, [fileURLToPath(new URL('./calls-tests.mjs', import.meta.url)), root, base], { minutes: 2 * COMMIT });
            row.tests = t.sent ?? { failed: t.late ? 'it was not done in time' : t.said.trim().split('\n').slice(-3).join(' | ').slice(0, 400) };
          }
        } catch (e) { row.failed = e.message; }
        add(row);
      }
      rmSync(root, { recursive: true, force: true, maxRetries: 5 });
    }
  } finally { rmSync(work, { recursive: true, force: true, maxRetries: 5 }); }
  tell(rows, left);
  if (tests) (await import('./calls-tests.mjs')).tell(rows, thingsOf);
}

const middle = (list) => list.toSorted((a, b) => a - b)[Math.floor(list.length / 2)] ?? 0;
function tell(rows, left) {
  const failed = rows.filter((r) => r.failed), ran = rows.filter((r) => !r.failed), things = ran.flatMap((r) => thingsOf(r.all).map((x) => ({ ...x, row: r }))), at = (x) => `${x.row.project} ${x.row.commit.slice(0, 10)} ${x.file}`;
  console.log(`\n${rows.length} commits of ${new Set(rows.map((r) => r.project)).size} projects. ${ran.filter((r) => !thingsOf(r.all).some((x) => languageOf(x.file))).length} change no code in a language it knows, ${failed.length} failed, ${ran.filter((r) => r.notInstalled).length} ran though not all could be installed.${left.length ? ` Not begun, as the time was over: ${left.length} (${left[0]} and so on).` : ''}`);
  for (const [lang, of] of [...Map.groupBy(things, (x) => languageOf(x.file) ?? 'other files')].sort((a, b) => b[1].length - a[1].length)) {
    const commits = [...Map.groupBy(of, (x) => x.row)], took = commits.map(([r]) => r.took);
    console.log(`\n${lang}: ${of.length} changed functions, files and lines in ${commits.length} commits of ${new Set(commits.map(([r]) => r.project)).size} projects, ${share(of.filter((x) => x.inputs).length, of.length)} called`);
    for (const end of ENDS) console.log(`  ${end.padEnd(8)} ${share(of.filter((x) => endOf(x) === end).length, of.length).padEnd(12)} commits where all is: ${share(commits.filter(([, xs]) => xs.every((x) => endOf(x) === end)).length, commits.length)}`);
    console.log(`  seconds of a commit: ${middle(took)} in the middle, ${Math.max(...took)} at most\n  why, most often:\n${why(of, 12) || '    nothing'}\n  what could not be read:\n${unread(of, at, 15)}`);
    // (Measured both ways: all that is handed out, and only that whose answer nobody takes.)
    const handed = of.filter((x) => x.handed), alone = handed.filter((x) => x.handed.alone && endOf(x) === 'in part');
    console.log(`  something else handed to code outside the project: ${share(handed.length, of.length)}, only counting where nobody takes the answer: ${share(handed.filter((x) => x.handed.free).length, of.length)}\n  in part for that alone: ${share(alone.length, of.length)}, and ${share(alone.filter((x) => x.handed.free).length, of.length)}`);
  }
  if (failed.length) console.log(`\nfailed:\n${failed.map((r) => `  ${r.project} ${r.commit?.slice(0, 10) ?? ''}: ${r.failed}`).join('\n')}`);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [first, ...rest] = process.argv.slice(2);
  if (first === '--one') await one(...rest);
  else if (!first) { console.error('which list?'); process.exitCode = 2; }
  else if (process.env.WRKR_THROWN_AWAY !== '1') { console.error('This installs and runs the code of other people. Only on a machine that is thrown away afterwards: WRKR_THROWN_AWAY=1'); process.exitCode = 2; }
  else await all(first, rest[0], Number(rest[1] ?? 300), rest[2] === 'tests');
}

// How many bugs does `wrkr verify` notice in apps it was not built on, and how often does it raise a false alarm?
//
//   node trial/verify/run.mjs --versions <version>[,<version>...] [--only <app>[:<case>+<case>],...] [--out out]
//   node trial/verify/run.mjs --plan <jobs> [--only ...]                         the same cases, shared out over jobs
//   node trial/verify/run.mjs --table <results.json>[,...] [--due <plan.json>]   one table of the results of many runs
//
// cases.json holds the apps (public repositories, each at one commit) and their cases: one change each, "broken" when a
// user would call it a bug, "same" when the app behaves as before. All were written from the source before the first run
// of any of them and are never edited since. A version is a commit or branch of this repository, or npm:<version> for a
// published one; it gets a folder and packages of its own. All versions run on the same machine, case by case in turn,
// each case in a process and a clone of its own, without an AI. out/results.json has everything a run said,
// out/RESULTS.md the tables. (--set <file> takes other cases than cases.json.)
// On a machine where all is there already, a version can be a folder with its packages, used as it is, and an app too
// (`at`: a repository at the app's commit, with its packages). That app is then used in place, one case after the
// other, and is as it was when a case is over.
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { spawn, spawnSync } from 'node:child_process';
import { freemem, tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url)), ROOT = resolve(HERE, '../..');
const WINDOWS = process.platform === 'win32';
const WALK_S = 300;   // what a walk had at most in the versions whose notes do not tell the clock from the limit
const CASE_MS = 12 * 60_000;   // a case that takes longer has no result: it is counted as not finished, never as right
const arg = (n, d = null) => { const i = process.argv.indexOf(`--${n}`); return i > 0 ? process.argv[i + 1] : d; };
const SET = arg('set', 'cases.json'), APPS = JSON.parse(readFileSync(resolve(HERE, SET), 'utf8'));

export function run(cmd, args, cwd, more = {}) {
  const r = spawnSync(cmd, args, { cwd, encoding: 'utf8', maxBuffer: 1 << 28, ...more });
  if (r.status !== 0) throw new Error(`${cmd} ${args.join(' ')}: ${(r.stderr || r.stdout || r.error?.message || '').trim().slice(0, 3000)}`);
  return (r.stdout ?? '').trim();
}
export const git = (cwd, ...a) => run('git', ['-c', 'user.name=trial', '-c', 'user.email=trial@example.invalid', '-c', 'commit.gpgsign=false', ...a], cwd);

/** npm ci refuses a lock file that is not complete; npm install then takes what it does name, and that is said. */
function install(cmd, dir) {
  const env = { ...process.env, HUSKY: '0' };
  try { run('sh', ['-c', cmd], dir, { env }); } catch (e) {
    if (!/in sync/.test(e.message)) throw e;
    console.log(`${dir.split('/').pop()}: npm install, because npm ci says: ${/npm error ((Missing|Invalid).*)/.exec(e.message)?.[1]}`);
    run('sh', ['-c', 'npm install --no-audit --no-fund'], dir, { env });
    git(dir, 'checkout', '-q', '--', 'package-lock.json');
  }
}

/** An app at its commit, with its dependencies, as a repository of its own whose one commit is the base of every case. */
export function prepare(name, work) {
  const app = APPS[name], dir = join(work, 'apps', name);
  if (app.at) return app.at;
  if (existsSync(dir)) return dir;
  const got = mkdtempSync(join(work, 'got-'));
  git(got, 'init', '-q');
  git(got, 'fetch', '-q', '--depth', '1', app.git, app.commit);
  git(got, 'checkout', '-q', 'FETCH_HEAD');
  mkdirSync(dirname(dir), { recursive: true });
  cpSync(join(got, app.folder ?? '.'), dir, { recursive: true, filter: (p) => p !== join(got, '.git') });
  rmSync(got, { recursive: true, force: true });
  for (const p of app.without ?? []) rmSync(join(dir, p), { recursive: true, force: true });
  for (const [p, text] of Object.entries(app.files ?? {})) writeFileSync(join(dir, p), text);
  git(dir, 'init', '-q', '-b', 'main');
  git(dir, 'add', '-A');
  git(dir, 'commit', '-q', '-m', 'base');
  if (app.install) install(app.install, dir);
  for (const n of app.needs ?? []) prepare(n, work);
  return dir;
}

const isFolder = (ref) => existsSync(join(ref, 'cli/verify/index.js'));
/** A branch or tag as the commit it is at now: every job of a round has to play the same one. */
function pinned(ref) {
  if (isFolder(ref)) return basename(ref);
  if (/^npm:|^[0-9a-f]{40}$/.test(ref)) return ref;
  const commit = git(ROOT, 'ls-remote', 'origin', `refs/heads/${ref}`, `refs/tags/${ref}`).split(/\s/)[0];
  if (!commit) throw new Error(`"${ref}" is no branch or tag of this repository; a commit needs all its 40 characters`);
  return commit;
}
/** The version to be measured: { ref, commit, dir }. One of npm has a version for its commit. */
export function version(ref, work) {
  if (isFolder(ref)) return { ref: basename(ref), commit: git(ref, 'rev-parse', 'HEAD') + (git(ref, 'status', '--porcelain', '--', 'cli', 'engine') ? ', changed since' : ''), dir: realpathSync(ref) };
  const browser = (cwd) => run('npx', ['playwright', 'install', ...(process.env.GITHUB_ACTIONS ? ['--with-deps'] : []), 'chromium'], cwd, { shell: WINDOWS });
  const [, published] = /^npm:(.+)$/.exec(ref) ?? [];
  if (published) {
    const home = join(work, 'versions', `npm-${published}`), dir = join(home, 'node_modules/thewrkr');
    if (!existsSync(dir)) {
      mkdirSync(home, { recursive: true });
      writeFileSync(join(home, 'package.json'), '{ "private": true }\n');
      run('npm', ['install', '--no-audit', '--no-fund', `thewrkr@${published}`], home, { shell: WINDOWS });
      browser(home);
    }
    return { ref, commit: ref, dir: realpathSync(dir), home: realpathSync(home) };
  }
  git(ROOT, 'fetch', '-q', '--depth', '1', 'origin', ref);
  const commit = git(ROOT, 'rev-parse', 'FETCH_HEAD'), dir = join(work, 'versions', commit);
  if (!existsSync(dir)) {
    git(ROOT, 'worktree', 'add', '-q', '--detach', dir, commit);
    install('npm ci --no-audit --no-fund', dir);
    browser(dir);
  }
  return { ref, commit, dir: realpathSync(dir) };
}

/** An app used in place, at its commit again: no change, nothing verify wrote or remembers. Its packages stay. */
function asItWas(app) {
  git(app.at, 'checkout', '-q', '-f', '-B', 'main', app.commit);
  git(app.at, 'worktree', 'prune');
  git(app.at, 'clean', '-fdq', '-x', '-e', 'node_modules');
  rmSync(join(app.at, '.git/wrkr-verify'), { recursive: true, force: true });
}

/** A clone of an app with the edits of one case (none: as it is) on a branch of their own: { top, dir }. */
export function checkout(app, c, from) {
  const top = app.at ? null : mkdtempSync(join(tmpdir(), 'case-')), dir = app.at ?? join(top, 'app');
  if (app.at) asItWas(app); else git(top, 'clone', '-q', from, dir);
  // its own dependencies, as in a person's checkout: a dev server may refuse files that a link leads to outside the project
  if (!app.at && existsSync(join(from, 'node_modules'))) run('cp', ['-al', join(from, 'node_modules'), join(dir, 'node_modules')]);
  writeFileSync(join(dir, '.git/info/exclude'), 'node_modules\nbuild\n');
  git(dir, 'checkout', '-q', '-B', 'base0');
  git(dir, 'checkout', '-q', '-B', 'work');
  for (const e of c?.edits ?? []) {
    const p = join(dir, e.file), text = readFileSync(p, 'utf8'), crlf = text.includes('\r\n'), was = text.replace(/\r\n/g, '\n');
    if (!was.includes(e.find)) throw new Error(`the line to change is not in ${e.file}`);
    const now = was.replace(e.find, () => e.replace);
    writeFileSync(p, crlf ? now.replace(/\n/g, '\r\n') : now);
  }
  if (c) git(dir, 'commit', '-q', '-a', '-m', app.message ?? `Update ${c.edits.map((e) => e.file).join(', ')}`);
  return { top, dir };
}
export const command = (app, apps) => app.start.replaceAll('%APPS%', apps).replaceAll('%PORT%', WINDOWS ? '%PORT%' : '$PORT');

/** One case on one version, in this process. */
async function one({ name, id, from, code, out, apps }) {
  const app = APPS[name], c = app.cases.find((x) => x.id === id), row = {}, log = [];
  const { top, dir } = checkout(app, c, from), start = command(app, apps);
  const t0 = Date.now(), at = () => ((Date.now() - t0) / 1000).toFixed(1);
  try {
    const { verifyLocal } = await import(pathToFileURL(join(code, 'cli/verify/index.js')).href);
    const r = await verifyLocal({ root: dir, base: 'base0', start, login: app.login ?? null, provider: null, world: false, log: (l) => { log.push(`${at()} ${l}`); console.error(`${at()} ${l}`); } });
    Object.assign(row, { compared: r.compared, exercised: r.exercised ?? null, skipped: r.skipped, screens: r.screens, flows: r.flows, walks: r.walks, read_only: r.read_only, not_compared: r.not_compared, notes: r.notes, findings: r.findings });
    // nothing found because nothing was compared is not a quiet result
    if (!r.findings.length && (r.skipped || r.compared === false)) row.error = `nothing was compared: ${r.skipped || r.notes?.join(' ') || 'no reason given'}`;
  } catch (e) { row.error = String(e.stack ?? e).slice(0, 3000); }
  row.seconds = Math.round((Date.now() - t0) / 1000);
  row.log = log;
  if (existsSync(join(dir, '.git/wrkr-verify'))) cpSync(join(dir, '.git/wrkr-verify'), join(dirname(out), 'walks', basename(out, '.json')), { recursive: true });
  writeFileSync(out, JSON.stringify(row));
  if (app.at) asItWas(app); else rmSync(top, { recursive: true, force: true, maxRetries: 5, retryDelay: 500 });
}

/** A process and all it started, whatever group they are in. */
export function stop(pid) {
  if (WINDOWS) { spawnSync('taskkill', ['/pid', String(pid), '/T', '/F'], { stdio: 'ignore' }); return; }
  const all = run('ps', ['-eo', 'pid=,ppid=']).split('\n').map((l) => l.trim().split(/\s+/).map(Number));
  const tree = [pid];
  for (let i = 0; i < tree.length; i++) tree.push(...all.filter(([, parent]) => parent === tree[i]).map(([p]) => p));
  for (const p of tree) try { process.kill(p, 'SIGKILL'); } catch { /* ended already */ }
}

const median = (l) => (l.length ? [...l].sort((a, b) => a - b)[Math.floor(l.length / 2)] : null);
/** noticed: any finding. A case without a result is not finished, whatever was expected. */
const verdict = (r) => (r.error ? 'not finished' : (r.kind === 'broken') === r.findings.length > 0 ? 'right' : r.kind === 'broken' ? 'missed' : 'false alarm');

/**
 * What a result is worth: did the changed line run, what ended the walk (its limit of steps, or the clock on a slow
 * machine), was a page not compared, was nothing sent that changes data. From the result's own fields where a version
 * has them, else from its notes; one that says nothing gives nothing here.
 */
export function worth(r) {
  const notes = r.notes ?? [], says = (re) => notes.some((n) => re.test(n)), walks = (r.log ?? []).map((l) => / walked .*?([\d.]+) s \(/.exec(l)?.[1]).filter(Boolean).map(Number);
  const own = r.walks?.some((w) => 'stopped' in w) ? r.walks : null, ends = own?.map((w) => w.stopped);
  const stopped = own ? ['clock', 'limit'].find((x) => ends.includes(x)) ?? '' : says(/^The walk stopped after .* before its limit/) ? 'clock' : says(/^The walk stopped at its limit/) ? (!r.walks && walks.some((n) => n >= WALK_S) ? 'clock' : 'limit') : '';
  // (how much was done at all: a walk that ends with nothing left to do may have done nothing)
  const done = own?.map((w) => w.actions) ?? (r.log ?? []).map((l) => / walked .*? (\d+) actions/.exec(l)?.[1]).filter(Boolean).map(Number);
  return {
    ran: r.exercised?.state ?? '', stopped, actions: done.length ? done.reduce((x, y) => x + y, 0) : '',
    apart: r.not_compared || own?.some((w) => w.not_compared?.length) || says(/^(Not at rest: |Not compared at |The two versions were not compared|The app did not come up here)/) ? 'yes' : '',
    readOnly: r.read_only || says(/which is one place for both|were not sent|was not sent/) ? 'yes' : '',
  };
}

function report(rows, versions) {
  const cell = (rs) => {
    const of = (kind) => rs.filter((r) => r.kind === kind), n = (kind, v) => of(kind).filter((r) => verdict(r) === v).length, secs = rs.filter((r) => !r.error).map((r) => r.seconds);
    return `${n('broken', 'right')} of ${of('broken').length} | ${n('same', 'false alarm')} of ${of('same').length} | ${rs.filter((r) => r.error).length} | ${median(secs) ?? '-'} | ${secs.length ? Math.max(...secs) : '-'}`;
  };
  const head = '| App | Version | Bugs noticed | False alarms | Not finished | Median s | Longest s |\n|---|---|---|---|---|---|---|';
  const md = ['# verify on apps it was not built on', '', ...versions.map((v) => `- ${v.ref}${v.commit === v.ref ? '' : `: commit ${v.commit}`}${v.failed ? ` (${v.failed.split('\n')[0].slice(0, 300)})` : ''}`), '', head], mine = (v) => rows.filter((r) => r.version === v.ref);
  for (const app of new Set(rows.map((r) => r.app))) for (const v of versions) md.push(`| ${app} | ${v.ref} | ${cell(mine(v).filter((r) => r.app === app))} |`);
  for (const v of versions) md.push(`| **all** | ${v.ref} | ${cell(mine(v))} |`);
  // a page nobody compared is not a quiet page
  for (const v of versions) md.push(`| **without the cases with a page not compared** | ${v.ref} | ${cell(mine(v).filter((r) => !worth(r).apart))} |`);
  md.push('', '| App | Case | Expected | Version | Result | s | Changed line | Actions | Walk ended by | Page not compared | Read only |', '|---|---|---|---|---|---|---|---|---|---|---|');
  for (const key of new Set(rows.map((r) => `${r.app}|${r.id}`))) for (const v of versions) {
    const r = mine(v).find((x) => `${x.app}|${x.id}` === key), w = r && worth(r);
    if (r) md.push(`| ${r.app} | ${r.id}: ${r.what} | ${r.kind} | ${v.ref} | ${verdict(r)} | ${r.seconds ?? '-'} | ${w.ran} | ${w.actions} | ${w.stopped} | ${w.apart} | ${w.readOnly} |`);
  }
  const not = rows.filter((r) => r.error);
  if (not.length) md.push('', '## Not finished, and why', '', ...not.map((r) => `- ${r.app} ${r.id}, ${r.version}: ${r.error.split('\n')[0].slice(0, 300)}`));
  return `${md.join('\n')}\n`;
}

/** The cases asked for: [{ app, cases }]. only: '<app>[:<case>+<case>],...', nothing for all. */
function chosen(only) {
  if (!only) return Object.entries(APPS).map(([app, a]) => ({ app, cases: a.cases }));
  return only.split(',').map((x) => x.trim()).filter(Boolean).map((x) => {
    const [app, ids] = x.split(':'), all = APPS[app]?.cases, want = ids?.split('+');
    if (!all) throw new Error(`no app "${app}"; there are ${Object.keys(APPS).join(', ')}`);
    for (const id of want ?? []) if (!all.some((c) => c.id === id)) throw new Error(`${app} has no case "${id}"; it has ${all.map((c) => c.id).join(', ')}`);
    return { app, cases: want ? all.filter((c) => want.includes(c.id)) : all };
  });
}

/** The cases shared out over at most `jobs` jobs: an app's stay together, and the largest share is halved while a job is free. */
function plan(jobs, only) {
  const parts = chosen(only).map(({ app, cases }) => [{ app, cases: cases.map((c) => c.id) }]), size = (p) => p.reduce((n, x) => n + x.cases.length, 0), bySize = () => parts.sort((a, b) => size(b) - size(a));
  while (parts.length > jobs) { bySize(); const last = parts.pop(); parts.at(-1).push(...last); }
  while (parts.length < jobs) {
    const [big] = bySize();
    if (big.length > 1) { parts.push([big.pop()]); continue; }
    const [{ app, cases }] = big;
    if (cases.length < 2) break;
    parts.push([{ app, cases: cases.splice(Math.ceil(cases.length / 2)) }]);
  }
  return bySize().map((p, i) => ({ job: i + 1, name: [...new Set(p.map((x) => x.app))].join(' '), only: p.map((x) => `${x.app}:${x.cases.join('+')}`).join(',') }));
}

/** A row for a case that never got as far as a result: it is not finished, and it is in the table. */
const lost = (app, c, v, error) => ({ app, id: c.id, kind: c.kind, what: c.what, version: v.ref, commit: v.commit, seconds: null, error, log: [] });

async function main() {
  const out = resolve(arg('out', 'out')), work = mkdtempSync(join(tmpdir(), 'trial-')), rows = [], versions = [];
  mkdirSync(join(out, 'walks'), { recursive: true });
  const keep = () => { writeFileSync(join(out, 'results.json'), JSON.stringify({ versions: versions.map(({ ref, commit, failed }) => ({ ref, commit, failed })), rows }, null, 1)); writeFileSync(join(out, 'RESULTS.md'), report(rows, versions)); };
  const put = (row) => { rows.push(row); keep(); console.log(`${verdict(row)}: ${row.app} ${row.id} (${row.kind}: ${row.what}) ${row.version.slice(0, 20)} ${row.seconds ?? '-'} s, change ${row.exercised?.state ?? '-'}, ${row.error?.split('\n')[0] ?? row.findings[0]?.title ?? ''}`); };
  for (const ref of arg('versions').split(',').map((x) => x.trim()).filter(Boolean)) {
    try { versions.push(version(ref, work)); } catch (e) { versions.push({ ref, commit: ref, dir: null, failed: `this version could not be set up: ${e.message}` }); }
    console.log(`version ${versions.at(-1).ref}: ${versions.at(-1).failed ?? versions.at(-1).commit}`);
  }
  let turn = 0;
  for (const { app: name, cases } of chosen(arg('only'))) {
    const app = APPS[name];
    let from;
    try { from = prepare(name, work); } catch (e) { for (const c of cases) for (const v of versions) put(lost(name, c, v, `the app could not be set up: ${e.message}`)); continue; }
    const api = app.api ? spawn(process.execPath, [join(HERE, 'api.mjs')], { stdio: 'inherit' }) : null;
    for (const c of cases) {
      // the version that goes first changes from case to case: it may warm up a cache for the other
      for (const v of turn++ % 2 ? [...versions].reverse() : versions) put(v.failed ? lost(name, c, v, v.failed) : await play({ name, c, v, from, work, out }));
    }
    if (api) stop(api.pid);
  }
  console.log(report(rows, versions));
}

/** One case on one version in a process of its own: its row, whatever becomes of that process. */
async function play({ name, c, v, from, work, out }) {
  const label = `${name}.${c.id}.${v.commit.replace(/\W/g, '-').slice(0, 12)}`, file = join(out, `${label}.json`), loaded = join(work, `${label}.txt`), free = Math.round(freemem() / 1e6);
  // as on a person's machine: nothing says CI, and no key of any kind is there
  const env = Object.fromEntries(Object.entries({ ...process.env, WRKR_DEBUG: '1', LOADED: loaded }).filter(([k]) => !/^(CI|GITHUB_|ACTIONS_|RUNNER_)|KEY|TOKEN/.test(k)));
  const task = JSON.stringify({ name, id: c.id, from, code: v.dir, out: file, apps: join(work, 'apps') });
  const child = spawn(process.execPath, ['--import', pathToFileURL(join(HERE, 'loaded.mjs')).href, fileURLToPath(import.meta.url), '--set', SET, '--one', task], { env, stdio: ['ignore', 'inherit', 'pipe'] });
  let said = '', late = false;
  child.stderr.on('data', (b) => { said += b; });
  const timer = setTimeout(() => { late = true; stop(child.pid); }, CASE_MS), code = await new Promise((ok) => child.on('close', ok));
  clearTimeout(timer);
  let got = null;
  try { got = JSON.parse(readFileSync(file, 'utf8')); } catch { /* none, or cut off */ }
  got ??= { error: late ? `stopped after ${CASE_MS / 60_000} minutes without a result` : `the run ended with ${code} and no result: ${said.slice(-1500)}`, seconds: null, log: said.split('\n') };
  rmSync(file, { force: true });
  const files = existsSync(loaded) ? readFileSync(loaded, 'utf8').trim().split('\n').map((u) => fileURLToPath(u)) : [];
  // foreign: what this version loaded from outside itself and its packages. It must be nothing.
  return { app: name, id: c.id, kind: c.kind, what: c.what, version: v.ref, commit: v.commit, free, late, ...got, code: files.filter((f) => /cli.verify.index\.js$/.test(f)), graph: files.filter((f) => /engine.graph.index\.mjs$/.test(f)), foreign: files.filter((f) => !f.startsWith(v.home ?? v.dir) && !f.startsWith(HERE)) };
}

/** One table of many runs. due: the plan they were to do; a case of it without a row was lost with its job, and says so. */
function together(files, due) {
  const all = files.filter((f) => existsSync(f)).flatMap((f) => { try { return [JSON.parse(readFileSync(f, 'utf8'))]; } catch { return []; } });
  const versions = [...new Map([...(due?.versions ?? []).map((ref) => ({ ref, commit: ref })), ...all.flatMap((x) => x.versions)].map((v) => [v.ref, v])).values()], rows = all.flatMap((x) => x.rows);
  for (const { only } of due?.jobs ?? []) for (const { app, cases } of chosen(only)) for (const c of cases) for (const v of versions) {
    if (!rows.some((r) => r.app === app && r.id === c.id && r.version === v.ref)) rows.push(lost(app, c, v, 'its job ended without a result'));
  }
  return { versions, rows };
}

if (arg('one')) { await one(JSON.parse(arg('one'))); process.exit(0); }
if (arg('plan')) {
  const only = arg('only'), versions = arg('versions', '').split(',').map((x) => x.trim()).filter(Boolean);
  if (!Number(arg('plan'))) throw new Error('--plan takes the number of jobs');
  console.log(JSON.stringify({ versions: versions.map(pinned), jobs: plan(Number(arg('plan')), only) }));
} else if (arg('table')) {
  const out = resolve(arg('out', 'out')), { versions, rows } = together(arg('table').split(','), arg('due') ? JSON.parse(readFileSync(arg('due'), 'utf8')) : null);
  mkdirSync(out, { recursive: true });
  writeFileSync(join(out, 'results.json'), JSON.stringify({ versions, rows }, null, 1));
  writeFileSync(join(out, 'RESULTS.md'), report(rows, versions));
  console.log(report(rows, versions));
} else if (process.argv[1] === fileURLToPath(import.meta.url)) await main();

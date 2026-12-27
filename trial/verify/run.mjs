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
//
//   node trial/verify/run.mjs --itself <times> [--slow <factor>] --versions ... [--only <app>,...]
//
// plays, in place of those cases, each app against itself: the change is one space at the end of a line, so there is
// nothing to find, and any finding is a failure. In turn no side, the old one and the new one has a slower processor
// (Chromium's own throttling). The table says too whether the walk took the same steps each time.
// On a machine where all is there already, a version can be a folder with its packages, used as it is, and an app too
// (`at`: a repository at the app's commit, with its packages). That app is then used in place, one case after the
// other, and is as it was when a case is over.
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { spawn, spawnSync } from 'node:child_process';
import { freemem, tmpdir } from 'node:os';
import { createRequire } from 'node:module';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url)), ROOT = resolve(HERE, '../..');
const WINDOWS = process.platform === 'win32';
const WALK_S = 300;   // what a walk had at most in the versions whose notes do not tell the clock from the limit
const CASE_MS = 12 * 60_000;   // a case that takes longer has no result: it is counted as not finished, never as right
const arg = (n, d = null) => { const i = process.argv.indexOf(`--${n}`); return i > 0 ? process.argv[i + 1] : d; };
const SET = arg('set', 'cases.json'), APPS = JSON.parse(readFileSync(resolve(HERE, SET), 'utf8'));
const TIMES = Number(arg('itself', 0)), SLOW = Number(arg('slow', 6)), SIDES = [null, 'base', 'head'];   // which side is slow, round by round
if (!Number.isInteger(TIMES) || TIMES < 0 || !(SLOW >= 1)) throw new Error('--itself takes a number of times, --slow how many times slower (1 or more)');
/** An app's case of the kind "itself": aimed at the line that another case of the app, `itself` in the file, begins at. */
const itself = (app) => { const { edits: [{ file, find }] } = app.cases.find((c) => c.id === app.itself); return { id: 'itself', kind: 'itself', what: `a space at the end of a line of ${file}`, edits: [{ file, after: find }] }; };
const casesOf = (app) => (TIMES ? [itself(app)] : app.cases);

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
    const at = was.indexOf(e.after ?? e.find), end = was.indexOf('\n', at);
    if (at < 0) throw new Error(`the line to change is not in ${e.file}`);
    const now = e.after ? `${was.slice(0, end)} ${was.slice(end)}` : was.replace(e.find, () => e.replace);
    writeFileSync(p, crlf ? now.replace(/\n/g, '\r\n') : now);
  }
  if (c) git(dir, 'commit', '-q', '-a', '-m', app.message ?? `Update ${c.edits.map((e) => e.file).join(', ')}`);
  return { top, dir };
}
export const command = (app, apps) => app.start.replaceAll('%APPS%', apps).replaceAll('%PORT%', WINDOWS ? '%PORT%' : '$PORT');

/**
 * From now on every page of one side runs on a processor `slow` times slower: Playwright's browser, as the version under
 * test starts it, is wrapped, and nothing in that version knows. A page's side is told by its address, which `where` has.
 */
function slowDown(code, side, slow, where) {
  const { chromium } = createRequire(join(code, 'cli/verify/index.js'))('playwright'), launch = chromium.launch.bind(chromium), done = { side, slow, pages: 0 };
  chromium.launch = async (...a) => {
    const browser = await launch(...a), context = browser.newContext.bind(browser);
    browser.newContext = async (...b) => {
      const c = await context(...b), page = c.newPage.bind(c);
      c.newPage = async (...d) => {
        const p = await page(...d), goto = p.goto.bind(p);
        let slowed = false;
        p.goto = async (url, ...e) => {
          if (!/^https?:/.test(url)) return goto(url, ...e);   // about:blank, between two visits, is nobody's
          const { origin } = new URL(url), whose = Object.keys(where).find((k) => where[k] === origin);
          if (!whose && !done.unknown) done.unknown = origin;
          if (whose === side && !slowed) { slowed = true; done.pages++; await (await c.newCDPSession(p)).send('Emulation.setCPUThrottlingRate', { rate: slow }); }
          return goto(url, ...e);
        };
        return p;
      };
      return c;
    };
    return browser;
  };
  return done;
}

/** One case on one version, in this process. */
async function one({ name, id, from, code, out, apps, round }) {
  const app = APPS[name], c = casesOf(app).find((x) => x.id === id), row = {}, log = [], where = {}, twice = c.kind === 'itself', side = twice ? SIDES[(round - 1) % SIDES.length] : null;
  const { top, dir } = checkout(app, c, from), start = command(app, apps);
  const t0 = Date.now(), at = () => ((Date.now() - t0) / 1000).toFixed(1);
  // (the version says on which address it serves which side)
  const hear = (l) => { const m = /^\s*(base|head): serving at (\S+)/.exec(l); if (m) where[m[1]] = new URL(m[2]).origin; log.push(`${at()} ${l}`); console.error(`${at()} ${l}`); };
  try {
    if (side) row.slowed = slowDown(code, side, SLOW, where);
    const { verifyLocal } = await import(pathToFileURL(join(code, 'cli/verify/index.js')).href);
    const r = await verifyLocal({ root: dir, base: 'base0', start, login: app.login ?? null, provider: null, world: false, ...(twice ? { calls: false } : {}), log: hear });
    Object.assign(row, { compared: r.compared, exercised: r.exercised ?? null, skipped: r.skipped, screens: r.screens, flows: r.flows, walks: r.walks, read_only: r.read_only, not_compared: r.not_compared, open: r.open, notes: r.notes, findings: r.findings });
    if (side && (!row.slowed.pages || row.slowed.unknown)) row.error = `the slow side was not to be told: ${row.slowed.unknown ? `a page was opened at ${row.slowed.unknown}` : 'none of its pages was opened'}`;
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
const verdict = (r) => (r.error ? 'not finished' : r.kind === 'itself' ? (r.findings.length ? 'failed' : 'right') : (r.kind === 'broken') === r.findings.length > 0 ? 'right' : r.kind === 'broken' ? 'missed' : 'false alarm');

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

/** The steps of a run, in order, each as { is, said, clocks, dice, apart }: `is` is the same in two runs that did the same. */
function steps(r) {
  const traces = (r.walks ?? []).map((w) => w.trace).filter(Boolean);
  if (traces.length) return traces.flat().map((t) => ({ ...t, is: JSON.stringify([t.route, t.act, t.state, t.differs]), said: `${t.act ?? `open ${t.route}`}${t.differs ? `, ${t.differs}` : ''}` }));
  // a version without a trace says its steps in the log only, long ones cut off
  return (r.log ?? []).map((l) => /^[\d.]+ {5}(\d+ \S.*)$/.exec(l)?.[1]).filter(Boolean).map((t) => ({ is: t, said: t.replace(/^\d+ /, '').split(', then ').at(-1) }));
}

/** Apps against themselves: findings, steps, and where two rounds or the two sides part. */
function alike(rows, versions) {
  const short = (t) => String(t ?? 'nothing more').replaceAll('|', '/').replace(/\s+/g, ' ').slice(0, 90), md = ['# verify, each app against itself', '', ...versions.map((v) => `- ${v.ref}${v.commit === v.ref ? '' : `: commit ${v.commit}`}`), '',
    'Both sides run the same app, so any finding is a failure. "Slow" is the side whose processor was slowed down, and how many times.', ''];
  for (const v of versions) {
    const mine = rows.filter((r) => r.version === v.ref), apps = [...new Set(mine.map((r) => r.app))], table = [], sums = { quiet: 0, same: 0, cut: 0, whole: 0, still: 0 };
    for (const app of apps) {
      const runs = mine.filter((r) => r.app === app).sort((a, b) => a.round - b.round), whole = runs.every((r) => !r.error), took = runs.map(steps), logged = runs.some((r) => !r.error && !r.walks?.some((w) => w.trace));
      const each = (f) => runs.map((r, i) => (r.error ? '-' : f(r, i))).join(' / ');
      // the first step at which any round does something else than the first round that has a result
      const first = runs.findIndex((r) => !r.error);
      let part = null;
      for (let i = first + 1; first >= 0 && i < runs.length; i++) {
        if (runs[i].error) continue;
        const [a, b] = [took[first], took[i]], n = Math.max(a.length, b.length), at = Array.from({ length: n }, (_, k) => k).find((k) => a[k]?.is !== b[k]?.is);
        // a round that the clock stopped earlier did not do anything else: it did less
        const cut = at !== undefined && ((!a[at] && worth(runs[first]).stopped === 'clock') || (!b[at] && worth(runs[i]).stopped === 'clock'));
        if (at !== undefined && (!part || part.cut > cut || (part.cut === cut && at < part.at))) part = { at, cut, text: `step ${at + 1}: round ${runs[first].round} "${short(a[at]?.said)}", round ${runs[i].round} "${short(b[at]?.said)}"${a[at] && b[at] && a[at].said === b[at].said ? ' (another state)' : ''}${cut ? ', stopped by the clock' : ''}` };
      }
      // and the first at which the two sides were not at the same moment, or not at the same chance
      let sides = null;
      took.forEach((l, i) => { const at = l.findIndex((t) => t.apart || (t.clocks && t.clocks[0] !== t.clocks[1]) || (t.dice && t.dice[0] !== t.dice[1])); if (at >= 0 && (!sides || at < sides.at)) { const t = l[at]; sides = { at, text: `round ${runs[i].round}, step ${at + 1}: ${[t.apart, t.clocks && t.clocks[0] !== t.clocks[1] ? `clocks ${t.clocks.join(' and ')} ms` : '', t.dice && t.dice[0] !== t.dice[1] ? `chance ${t.dice.join(' and ')}` : ''].filter(Boolean).join(', ')}` }; } });
      const quiet = whole && runs.every((r) => !r.findings.length), some = took.some((l, i) => !runs[i].error && l.length);
      if (whole) sums.whole++;
      if (quiet) sums.quiet++;
      if (whole && some && !part) sums.same++;
      if (whole && part?.cut) sums.cut++;
      if (whole && runs.every((r) => !worth(r).actions)) sums.still++;
      table.push(`| ${app} | ${runs.map((r) => (r.slowed ? `${r.slowed.side} ${r.slowed.slow}x` : r.error ? '-' : 'none')).join(' / ')} | ${!whole ? 'not finished' : quiet ? 'right' : 'failed'} | ${each((r) => r.findings.length)} | ${each((_, i) => took[i].length)} | ${part ? part.text : some ? 'none' : first < 0 ? '-' : 'no steps'}${logged ? ' (from the log)' : ''} | ${sides ? sides.text : first < 0 ? '-' : logged ? 'not said' : 'none'} | ${each((r) => worth(r).stopped || 'done')} | ${each((r) => worth(r).apart || 'no')} | ${each((r) => r.seconds)} |`);
    }
    md.push(`## ${v.ref}`, '', `Of ${apps.length} apps ${sums.whole} finished in every round, ${sums.quiet} of them without a finding; ${sums.same} took the same steps every time, ${sums.cut} more the same as far as the clock let them.${sums.still ? ` In ${sums.still} nothing was done but opening pages, which shows little.` : ''}`, '',
      '| App | Slow | Result | Findings | Steps | First step at which two rounds differ | First step at which the two sides part | Walk ended by | Page not compared | s |', '|---|---|---|---|---|---|---|---|---|---|', ...table, '');
    const found = mine.filter((r) => !r.error && r.findings.length);
    if (found.length) md.push('Findings, all of them wrong:', '', ...found.flatMap((r) => r.findings.map((f) => `- ${r.app}, round ${r.round}: ${short(f.title)}`)), '');
  }
  return md;
}

function report(rows, versions) {
  const twice = rows.filter((r) => r.kind === 'itself');
  if (twice.length) return `${[...alike(twice, versions), ...unfinished(twice)].join('\n')}\n`;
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
  return `${[...md, ...unfinished(rows)].join('\n')}\n`;
}
function unfinished(rows) {
  const not = rows.filter((r) => r.error);
  return not.length ? ['', '## Not finished, and why', '', ...not.map((r) => `- ${r.app} ${r.id}${r.round ? ` round ${r.round}` : ''}, ${r.version}: ${r.error.split('\n')[0].slice(0, 300)}`)] : [];
}

/** The cases asked for: [{ app, cases }]. only: '<app>[:<case>+<case>],...', nothing for all. */
function chosen(only) {
  if (!only) return Object.entries(APPS).map(([app, a]) => ({ app, cases: casesOf(a) }));
  return only.split(',').map((x) => x.trim()).filter(Boolean).map((x) => {
    const [app, ids] = x.split(':'), all = APPS[app] && casesOf(APPS[app]), want = ids?.split('+');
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
const lost = (app, c, v, error, round) => ({ app, id: c.id, kind: c.kind, ...(round ? { round } : {}), what: c.what, version: v.ref, commit: v.commit, seconds: null, error, log: [] });

async function main() {
  const out = resolve(arg('out', 'out')), work = mkdtempSync(join(tmpdir(), 'trial-')), rows = [], versions = [];
  mkdirSync(join(out, 'walks'), { recursive: true });
  const keep = () => { writeFileSync(join(out, 'results.json'), JSON.stringify({ versions: versions.map(({ ref, commit, failed }) => ({ ref, commit, failed })), rows }, null, 1)); writeFileSync(join(out, 'RESULTS.md'), report(rows, versions)); };
  const put = (row) => { rows.push(row); keep(); console.log(`${verdict(row)}: ${row.app} ${row.id} (${row.kind}: ${row.what}) ${row.version.slice(0, 20)} ${row.seconds ?? '-'} s, change ${row.exercised?.state ?? '-'}, ${row.error?.split('\n')[0] ?? row.findings[0]?.title ?? ''}`); };
  for (const ref of arg('versions').split(',').map((x) => x.trim()).filter(Boolean)) {
    try { versions.push(version(ref, work)); } catch (e) { versions.push({ ref, commit: ref, dir: null, failed: `this version could not be set up: ${e.message}` }); }
    console.log(`version ${versions.at(-1).ref}: ${versions.at(-1).failed ?? versions.at(-1).commit}`);
  }
  // a usual case is played once, an app against itself so many times (what is wrong with a set-up is wrong each time)
  const rounds = TIMES ? Array.from({ length: TIMES }, (_, i) => i + 1) : [undefined];
  let turn = 0;
  for (const { app: name, cases } of chosen(arg('only'))) {
    const app = APPS[name];
    let from;
    try { from = prepare(name, work); } catch (e) { for (const c of cases) for (const n of rounds) for (const v of versions) put(lost(name, c, v, `the app could not be set up: ${e.message}`, n)); continue; }
    const api = app.api ? spawn(process.execPath, [join(HERE, 'api.mjs')], { stdio: 'inherit' }) : null;
    for (const c of cases) for (const round of rounds) {
      // the version that goes first changes from case to case: it may warm up a cache for the other
      for (const v of turn++ % 2 ? [...versions].reverse() : versions) put(v.failed ? lost(name, c, v, v.failed, round) : await play({ name, c, v, from, work, out, round }));
    }
    if (api) stop(api.pid);
  }
  console.log(report(rows, versions));
}

/** One case on one version in a process of its own: its row, whatever becomes of that process. */
async function play({ name, c, v, from, work, out, round }) {
  const label = `${name}.${c.id}${round ?? ''}.${v.commit.replace(/\W/g, '-').slice(0, 12)}`, file = join(out, `${label}.json`), loaded = join(work, `${label}.txt`), free = Math.round(freemem() / 1e6);
  // as on a person's machine: nothing says CI, and no key of any kind is there
  const env = Object.fromEntries(Object.entries({ ...process.env, WRKR_DEBUG: '1', LOADED: loaded }).filter(([k]) => !/^(CI|GITHUB_|ACTIONS_|RUNNER_)|KEY|TOKEN/.test(k)));
  const task = JSON.stringify({ name, id: c.id, from, code: v.dir, out: file, apps: join(work, 'apps'), round });
  const child = spawn(process.execPath, ['--import', pathToFileURL(join(HERE, 'loaded.mjs')).href, fileURLToPath(import.meta.url), '--set', SET, ...(TIMES ? ['--itself', String(TIMES), '--slow', String(SLOW)] : []), '--one', task], { env, stdio: ['ignore', 'inherit', 'pipe'] });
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
  return { app: name, id: c.id, kind: c.kind, ...(round ? { round } : {}), what: c.what, version: v.ref, commit: v.commit, free, late, ...got, code: files.filter((f) => /cli.verify.index\.js$/.test(f)), graph: files.filter((f) => /engine.graph.index\.mjs$/.test(f)), foreign: files.filter((f) => !f.startsWith(v.home ?? v.dir) && !f.startsWith(HERE)) };
}

/** One table of many runs. due: the plan they were to do; a case of it without a row was lost with its job, and says so. */
function together(files, due) {
  const all = files.filter((f) => existsSync(f)).flatMap((f) => { try { return [JSON.parse(readFileSync(f, 'utf8'))]; } catch { return []; } });
  const versions = [...new Map([...(due?.versions ?? []).map((ref) => ({ ref, commit: ref })), ...all.flatMap((x) => x.versions)].map((v) => [v.ref, v])).values()], rows = all.flatMap((x) => x.rows);
  for (const { only } of due?.jobs ?? []) for (const { app, cases } of chosen(only)) for (const c of cases) for (const v of versions) for (const n of TIMES ? Array.from({ length: TIMES }, (_, i) => i + 1) : [undefined]) {
    if (!rows.some((r) => r.app === app && r.id === c.id && r.version === v.ref && r.round === n)) rows.push(lost(app, c, v, 'its job ended without a result', n));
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

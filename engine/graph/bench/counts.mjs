// What versions of the graph tell as certain, what they leave open and why, on pull requests that were really made and on whole
// projects. Everything is fetched: the versions from this repository, the projects from the network.
//
//   node engine/graph/bench/counts.mjs changes --from 1 --count 10 --at <commit>,<commit> --out out
//   node engine/graph/bench/counts.mjs whole cal --at <commit>,<commit> --out out [--memory 6000] [--under '^packages/lib/']
//   node engine/graph/bench/counts.mjs say <folder> [<folder> ...]        (all .jsonl below them, put together)
//
// Commits are whole ones (40 letters). Which pull requests and projects: counts/projects.json.
import { execFileSync, spawnSync } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, symlinkSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { say } from './counts/say.mjs';

const here = dirname(fileURLToPath(import.meta.url)), own = resolve(here, '../../..'), work = resolve(process.env.BENCH_WORK || 'bench-work');
const [what, ...rest] = process.argv.slice(2), option = (n, or) => { const i = rest.indexOf(`--${n}`); return i < 0 ? or : rest[i + 1]; };
const list = JSON.parse(readFileSync(join(here, 'counts/projects.json'), 'utf8')), git = (cwd, ...args) => execFileSync('git', ['-c', 'core.longpaths=true', ...args], { cwd, encoding: 'utf8', maxBuffer: 1e9 }).trim();

/** The engine as it was at a commit, in a folder of its own. It uses the packages that are installed here. */
function version(sha) {
  const root = join(work, 'at', sha);
  if (existsSync(join(root, 'engine'))) return root;
  mkdirSync(join(work, 'at'), { recursive: true });
  try { git(own, 'cat-file', '-e', `${sha}^{commit}`); } catch { git(own, 'fetch', '-q', '--depth=1', 'origin', sha); }
  git(own, 'worktree', 'add', '-q', '--detach', root, sha);
  if (!existsSync(join(work, 'at', 'node_modules'))) symlinkSync(join(own, 'node_modules'), join(work, 'at', 'node_modules'), 'junction');
  return root;
}
/** A project with these commits, each with all of its files and nothing before it. */
function project(repo, ...commits) {
  const root = join(work, repo.replace('/', '-'));
  if (!existsSync(join(root, '.git'))) { mkdirSync(root, { recursive: true }); git(root, 'init', '-q'); git(root, 'remote', 'add', 'origin', `https://github.com/${repo}.git`); }
  for (const c of commits) try { git(root, 'cat-file', '-e', `${c}^{commit}`); } catch { git(root, 'fetch', '-q', '--depth=1', 'origin', c); }
  return root;
}
/** Runs one count in a process of its own; one that fails is a line of the result too. */
function count(script, sha, args, name, out) {
  const r = spawnSync(process.execPath, [`--max-old-space-size=${option('memory', 6000)}`, join(here, 'counts', script), version(sha), ...args], { encoding: 'utf8', maxBuffer: 1e9 });
  const line = r.status === 0 ? JSON.parse(r.stdout.trim().split('\n').pop()) : { failed: `${r.stderr}\nexit ${r.status} ${r.signal || ""} ${r.error || ""}`.slice(-2000) };
  appendFileSync(out, `${JSON.stringify({ what, name, at: sha.slice(0, 8), ...line })}\n`);
  console.log(name, sha.slice(0, 8), line.failed ? `FAILED ${line.failed.slice(-300)}` : `${line.s} s, ${line.MB} MB`);
}

if (what === 'say') {
  const files = (p) => (p.endsWith('.jsonl') ? [p] : readdirSync(p, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? files(join(p, e.name)) : e.name.endsWith('.jsonl') ? [join(p, e.name)] : [])));
  say(rest.flatMap(files).flatMap((p) => readFileSync(p, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l))));
} else {
  const at = option('at', git(own, 'rev-parse', 'HEAD')).split(','), out = resolve(option('out', 'out'));
  if (at.some((c) => !/^[0-9a-f]{40}$/.test(c))) throw new Error('--at takes whole commits, 40 letters each');
  mkdirSync(out, { recursive: true });
  if (what === 'changes') {
    const from = Number(option('from', 1)), some = list.changes.slice(from - 1, from - 1 + Number(option('count', list.changes.length)));
    for (const c of some) { const root = project(c.repo, c.base, c.head); for (const sha of at) count('change.mjs', sha, [root, c.base, c.head], c.name, join(out, `changes-${from}.jsonl`)); }
  } else if (what === 'whole' && list.whole[rest[0]]) {
    const p = list.whole[rest[0]], root = project(p.repo, p.at);
    for (const sha of at) count('whole.mjs', sha, [root, p.at, p.lang, option('under', p.under || '')], rest[0], join(out, `whole-${rest[0]}.jsonl`));
  } else throw new Error(`counts.mjs changes | whole ${Object.keys(list.whole).join('|')} | say`);
}

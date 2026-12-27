// What the wrkr says about itself has to be true: which base branch, what is ready to run,
// and (with no AI) the few checks that need none. Small, pure where it can be.
import { WORKTREE, oursOf } from '../engine/graph/project.mjs';
import { find } from '../engine/secrets/index.js';
import { spawnSync } from 'node:child_process';
import { readFileSync, writeFileSync, mkdirSync, existsSync, statSync } from 'node:fs';
import { join } from 'node:path';

const git = (cwd, args) => spawnSync('git', args, { cwd, encoding: 'utf8', windowsHide: true, maxBuffer: 64 * 1024 * 1024 });
const ok = (cwd, ref) => git(cwd, ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`]).status === 0;

/** The branch changes are compared with: origin/HEAD, else the first of main, master, trunk, develop that exists. null: none. */
export function baseRef(cwd) {
  const h = git(cwd, ['symbolic-ref', '--short', 'refs/remotes/origin/HEAD']);
  if (h.status === 0 && h.stdout.trim() && ok(cwd, h.stdout.trim())) return h.stdout.trim();
  for (const b of ['main', 'master', 'trunk', 'develop']) if (ok(cwd, b)) return b;
  for (const b of ['origin/main', 'origin/master']) if (ok(cwd, b)) return b;
  return null;
}

/** The files changed against the base and in the working tree, without the wrkr's own folder. */
export function changedFiles(cwd, base) {
  const a = base ? git(cwd, ['diff', '--name-only', `${base}...`]) : { status: 1, stdout: '' };
  const b = git(cwd, ['diff', '--name-only', 'HEAD']);
  const c = git(cwd, ['ls-files', '--others', '--exclude-standard']);
  if (a.status !== 0 && b.status !== 0) return null;
  return [...new Set([a.stdout, b.stdout, c.stdout].flatMap((s) => (s ?? '').split('\n')).filter(Boolean))].filter((f) => !f.startsWith('.wrkr/'));
}

// ---- the checks that need no AI, for a review that has none ----
const RULES = [
  // what counts as a secret: engine/secrets, the list of the security engine too
  { id: 'secret-key', secret: (s) => s.id && s.id !== 'private-key', title: 'A secret key is in the code', sev: 'high', msg: 'This looks like a live key. Move it to an environment variable and rotate it: it is in git history now.' },
  { id: 'private-key', secret: (s) => s.id === 'private-key', title: 'A private key is in the code', sev: 'high', msg: 'Remove it, rotate it, and keep keys out of the repository.' },
  { id: 'hardcoded-secret', secret: (s) => !s.id, title: 'A password or token is written into the code', sev: 'medium', msg: 'Read it from the environment instead of writing it in the file.' },
  { id: 'eval', re: /(^|[^\w.$])(eval|new Function)\s*\(/, title: 'eval runs text as code', sev: 'high', msg: 'Anything that reaches this call can run on your server or in your user\'s browser. Parse the data instead.' },
];
const LONG = 400_000, WIDE = 2000;   // bytes of a file, letters of a line: what is longer is not looked at here, and that is said

/** Added lines (of a unified diff with no context) as [{ file, line, text }]. */
export function addedLines(diff) {
  const out = [];
  let file = null; let n = 0;
  for (const l of diff.split('\n')) {
    if (l.startsWith('+++ ')) { file = l.slice(4).replace(/^b\//, ''); if (file === '/dev/null') file = null; continue; }
    const h = /^@@ -\S+ \+(\d+)/.exec(l);
    if (h) { n = Number(h[1]); continue; }
    if (file && l.startsWith('+') && !l.startsWith('+++')) { out.push({ file, line: n, text: l.slice(1) }); n++; }
  }
  return out;
}

/** Secrets and eval in what changed: no AI, no network. { findings, unchecked }: findings in the review tool's shape, and what was not looked at with the reason. */
export function quickFindings(cwd, base) {
  const lines = [], ours = oursOf(cwd, WORKTREE), unchecked = new Map(), left = (file, reason) => { if (!unchecked.has(file)) unchecked.set(file, { file, reason }); return true; };
  const apart = (f) => f.startsWith('.wrkr/') || (ours.not(f) ? left(f, ours.not(f).why) : false);
  const d = git(cwd, ['diff', '--unified=0', '--no-color', base ?? 'HEAD']);
  if (d.status === 0) lines.push(...addedLines(d.stdout));
  const u = git(cwd, ['ls-files', '--others', '--exclude-standard']);
  for (const f of (u.stdout ?? '').split('\n').filter(Boolean)) {
    if (apart(f)) continue;
    try {
      const p = join(cwd, f);
      if (!existsSync(p) || (statSync(p).size > LONG && left(f, `longer than ${LONG / 1000} KB`))) continue;
      const all = readFileSync(p, 'utf8');
      if (!all.includes('\0')) all.split('\n').forEach((text, i) => lines.push({ file: f, line: i + 1, text }));
    } catch { /* unreadable */ }
  }
  const found = [];
  const seen = new Set();
  for (const [i, { file, line, text }] of lines.entries()) {
    if (apart(file) || (text.length > WIDE && left(file, `has lines longer than ${WIDE} letters: those were not looked at`))) continue;
    // (a private key is told from its first line by the one after it)
    const next = lines[i + 1]?.file === file ? lines[i + 1].text : '', secret = find(`${text}\n${next}`).find((s) => s.line === 1);
    for (const r of RULES) {
      if (!(r.re ? r.re.test(text) : secret && r.secret(secret))) continue;
      const k = `${r.id}|${file}|${line}`;
      if (seen.has(k)) continue;
      seen.add(k);
      found.push({ id: `quick-${r.id}-${file}-${line}`.replace(/[^A-Za-z0-9._-]+/g, '-'), rule: `quick/${r.id}`, severity: r.sev, title: r.title, message: r.msg, file, line, how_checked: 'AI-free rule (no AI was set up)' });
    }
  }
  return { findings: found, unchecked: [...unchecked.values()] };
}

// ---- what is ready ----
/** One row per check: { check, ready, text }. Pure over what it is given. */
export function readiness({ ai, security = { ok: true }, urlSet, startSet, browser }) {
  const aiReady = ai && ai.source && ai.source !== 'none';
  return [
    { check: 'review', ready: !!aiReady, text: aiReady ? `ready (AI: ${ai.label})` : 'needs an AI (`wrkr ai` signs in to a coding agent, or set ANTHROPIC_API_KEY); until then only what needs no AI is checked: secrets, eval, and calls and requests that a change breaks' },
    { check: 'security', ready: !!security.ok, text: security.ok ? 'ready' : security.why },
    { check: 'accessibility', ready: !!urlSet, text: !urlSet ? 'needs a URL (--url, or accessibility.urls in .wrkr.yml)' : browser === false ? 'ready; the first check downloads a browser, once (about 320 MB)' : 'ready' },
    { check: 'agent readiness', ready: !!urlSet, text: urlSet ? 'ready' : 'needs a URL (--url, or agent_readiness.url in .wrkr.yml)' },
    { check: 'verify', ready: true, text: startSet ? 'ready' : 'ready for changed functions; screens too where the project says how it starts (else: --start "npm run dev", or WRKR_VERIFY_START)' },
  ];
}
export const readinessLines = (rows) => rows.map((r) => `  ${r.check.padEnd(16)} ${r.text}`);

/**
 * .wrkr/ is local state (runs, raw reports); only the learnings are committed. Written on init and on
 * the first run. Returns the file when it was written here, else null.
 */
export function ensureWrkrIgnore(root) {
  try {
    const dir = join(root, '.wrkr');
    const f = join(dir, '.gitignore');
    if (existsSync(f)) return null;
    mkdirSync(dir, { recursive: true });
    writeFileSync(f, '# local wrkr state; the learnings are shared with your team and CI\n*\n!.gitignore\n!learnings.json\n');
    return f;
  } catch { return null; /* read-only checkout: nothing to keep out of git */ }
}

/**
 * The workflow file older versions of `wrkr init` wrote, or null. It uses a GitHub Action that was
 * never published, so it never ran.
 */
export function deadWorkflow(root) {
  const top = git(root, ['rev-parse', '--show-toplevel']);
  const f = join(top.status === 0 ? top.stdout.trim() : root, '.github', 'workflows', 'wrkr.yml');
  try { return /^\s*-?\s*uses:\s*['"]?thewrkr\/wrkr@/m.test(readFileSync(f, 'utf8')) ? f : null; } catch { return null; }
}
export const DEAD_WORKFLOW = '.github/workflows/wrkr.yml never worked, because the GitHub Action it uses was never published: delete it.';

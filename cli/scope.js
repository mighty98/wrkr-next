// What a run looks at: the change, or the whole project, or a selection. One answer for every check,
// so `wrkr check` never mixes a reviewed change with a whole-folder scan.
//
//   change    what this work changed, compared with its base (uncommitted, this branch, a pull
//             request). Each check still reads the whole project for context; it reports only what
//             the change adds, touches or breaks.
//   whole     the whole project as it is now (after the first run, only what changed is redone).
//   selected  whole, but only these files, folders or routes (--only).
//
// Who decides: the person, when they say so (--scope, --only, scope: in .wrkr.yml); otherwise the
// moment: a pull request, a git hook or a coding agent mean the change; the default branch in CI,
// a schedule, no git, or nothing changed here mean the whole project. Every run says which it is
// and why, in one line, with the flag that gives the other one.
import { spawnSync } from 'node:child_process';

const git = (cwd, args) => {
  const r = spawnSync('git', args, { cwd, encoding: 'utf8', windowsHide: true, maxBuffer: 64 * 1024 * 1024 });
  return r.status === 0 ? r.stdout : null;
};
const one = (cwd, args) => git(cwd, args)?.trim() || null;

/** A pull or merge request build on any of the git hosts the wrkr supports. */
export function prFromEnv(env = process.env) {
  if (/^pull_request/.test(env.GITHUB_EVENT_NAME ?? '')) return env.GITHUB_REF?.match(/refs\/pull\/(\d+)/)?.[1] ?? 'yes';
  return env.CI_MERGE_REQUEST_IID || env.BITBUCKET_PR_ID || env.SYSTEM_PULLREQUEST_PULLREQUESTID
    || (env.GITEA_ACTIONS && /^pull_request/.test(env.GITHUB_EVENT_NAME ?? '') ? 'yes' : null) || null;
}

/**
 * The scope of this run.
 * @param {{ root: string, opts?: object, config?: object, env?: object, caller?: 'person'|'agent'|'hook', baseRef?: (root: string, given?: string) => string|null }} a
 * @returns {{ mode: 'change'|'whole'|'selected', only: string[], base: string|null, files: {path:string,status:string}[]|null, moment: string, why: string, other: string }}
 */
export function resolveScope({ root, opts = {}, config = {}, env = process.env, caller = 'person', baseRef }) {
  const only = String(opts.only ?? '').split(',').map((s) => s.trim()).filter(Boolean);
  const asked = opts.whole ? 'whole' : opts.scope ?? (config.scope && config.scope !== 'auto' ? config.scope : null);
  if (asked && !['change', 'whole'].includes(asked)) throw Object.assign(new Error(`--scope is change or whole, not ${asked}`), { exitCode: 2 });
  const isGit = !!one(root, ['rev-parse', '--git-dir']);
  const pr = opts.pr ?? prFromEnv(env);
  const base = isGit ? (baseRef ? baseRef(root, opts.base) : opts.base ?? null) : null;
  const changed = isGit && base ? changedFiles(root, base) : null;
  const moment = opts.pr ? 'pull request' : pr ? 'pull request build' : caller === 'hook' ? 'git hook' : caller === 'agent' ? 'coding agent'
    : env.CI ? 'CI build' : !isGit ? 'no git' : 'here';
  const result = (mode, why) => ({
    mode, only, base: mode === 'change' ? base : null, files: mode === 'change' ? changed : null, moment, why,
    other: mode === 'change' ? 'the whole project: --scope whole' : isGit && base ? `only what changed: --scope change${base ? ` (compared with ${base})` : ''}` : 'only what changed needs git',
  });
  if (only.length) return result('selected', `you chose ${only.join(', ')}`);
  if (asked === 'whole') return result('whole', opts.scope || opts.whole ? 'you asked for the whole project' : 'scope: whole in .wrkr.yml');
  if (asked === 'change') {
    if (!isGit) throw Object.assign(new Error('--scope change needs git: there is no change to compare here (run with --scope whole)'), { exitCode: 2 });
    if (!base && !pr) throw Object.assign(new Error('--scope change: no base branch found; pass --base <branch>'), { exitCode: 2 });
    return result('change', opts.scope ? 'you asked for the change' : 'scope: change in .wrkr.yml');
  }
  if (pr) return result('change', 'a pull request is judged by what it changes');
  if (opts.base && isGit) return result('change', `you gave a base (${opts.base})`);
  if (caller === 'hook') return result('change', 'a hook checks what you commit or push');
  if (!isGit) return result('whole', 'not a git repository, so there is no change to compare');
  if (!base) return result('whole', 'no base branch to compare with');
  if (env.CI) return result('whole', `a CI build of ${one(root, ['rev-parse', '--abbrev-ref', 'HEAD']) ?? 'the branch'} keeps the whole project's baseline`);
  if (changed && changed.length) return result('change', `${changed.length} file${changed.length === 1 ? '' : 's'} changed compared with ${base}`);
  return result('whole', `nothing changed compared with ${base}`);
}

/** Files changed since where this work left `base`: committed, staged, unstaged and new. */
export function changedFiles(root, base) {
  const mb = one(root, ['merge-base', base, 'HEAD']);
  if (!mb) return null;
  const own = (p) => p.startsWith('.wrkr/') || p.startsWith('wrkr-report/');
  const files = (git(root, ['diff', '--name-status', '--no-renames', mb]) ?? '').split('\n').filter(Boolean)
    .map((l) => { const [status, ...p] = l.split('\t'); return { path: p.join('\t'), status }; });
  for (const p of (git(root, ['ls-files', '--others', '--exclude-standard']) ?? '').split('\n').filter(Boolean)) files.push({ path: p, status: 'A' });
  return files.filter((f) => !own(f.path));
}

/** The one line every run starts with. */
export function scopeLine(s, detail = '') {
  const what = s.mode === 'change' ? `What changed${s.base ? ` (compared with ${s.base})` : ''}` : s.mode === 'selected' ? `Only ${s.only.join(', ')}` : 'The whole project';
  return `${what}${detail ? `: ${detail}` : ''}. Why: ${s.why}.${s.mode === 'selected' ? '' : ` For ${s.other}.`}`;
}

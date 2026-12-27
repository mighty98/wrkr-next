// In CI on a pull request, .wrkr.yml and what the team dismissed (.wrkr/learnings.json) are read from the
// pull request's BASE branch, never from the pull request itself: a pull request cannot loosen its own rules
// (ai.allow above all, but also fail_on and block_on), nor excuse what is found in it. This holds in your own CI on any git host.
//   GitHub Actions, Gitea, Forgejo  GITHUB_BASE_REF
//   GitLab                          CI_MERGE_REQUEST_TARGET_BRANCH_NAME
//   Bitbucket                       BITBUCKET_PR_DESTINATION_BRANCH
//   Azure Pipelines                 SYSTEM_PULLREQUEST_TARGETBRANCH (refs/heads/<name>)
// The base is fetched (shallow) into refs/remotes/wrkr-base/<name>; when it cannot be read the run
// stops (exit 2) instead of using the pull request's copy.
import { spawnSync } from 'node:child_process';

/** The pull request's target branch in CI, or null (not a pull request run). */
export function baseBranch(env = process.env) {
  const raw = env.GITHUB_BASE_REF || env.CI_MERGE_REQUEST_TARGET_BRANCH_NAME || env.BITBUCKET_PR_DESTINATION_BRANCH || env.SYSTEM_PULLREQUEST_TARGETBRANCH || '';
  const name = raw.trim().replace(/^refs\/heads\//, '');
  return name || null;
}

const gitRunner = (root) => (args) => {
  const r = spawnSync('git', args, { cwd: root, encoding: 'utf8', windowsHide: true });
  return { ok: r.status === 0, out: (r.stdout ?? '').trim(), err: (r.stderr ?? '').trim() };
};

/**
 * Point WRKR_CONFIG_REF at the base branch (env is changed in place).
 * -> null (not a pull request, or WRKR_CONFIG_REF already set by the user) | { ref, branch, changed }
 * changed: the pull request edits either (its edits count once it is merged).
 * Throws when the base branch cannot be fetched or read.
 */
export function pinConfigToBase({ root = process.cwd(), env = process.env, git = gitRunner(root) } = {}) {
  if (env.WRKR_CONFIG_REF) return null;
  const branch = baseBranch(env);
  if (!branch) return null;
  if (!git(['check-ref-format', '--branch', branch]).ok) throw new Error(`The pull request's base branch "${branch}" is not a branch name git accepts.`);
  const local = `refs/remotes/wrkr-base/${branch}`;
  const fetched = git(['fetch', '--no-tags', '--depth=1', 'origin', `+refs/heads/${branch}:${local}`]);
  let ref = fetched.ok ? local : null;
  if (!ref && git(['rev-parse', '--verify', '--quiet', `refs/remotes/origin/${branch}^{commit}`]).ok) ref = `refs/remotes/origin/${branch}`;
  if (!ref) throw new Error(`Cannot read .wrkr.yml from the base branch ${branch} (git fetch origin ${branch} failed: ${fetched.err.split('\n')[0] || 'no output'}). The pull request's own copy is not used, so it cannot change its own rules.`);
  env.WRKR_CONFIG_REF = ref;
  const changed = git(['diff', '--quiet', ref, '--', '.wrkr.yml', '.wrkr.yaml', '.wrkr.json', '.github/wrkr.yml', '.wrkr/learnings.json']);
  return { ref, branch, changed: !changed.ok };
}

// The git-host layer: one interface, an adapter per host.
//
//   detectHost(env, { remoteUrl }) -> { kind, repo, number, api|server|collection, token, authType, user, source }
//   createHost(detected)           -> adapter (see below)
//   describeHost(detected)         -> the same without the token, safe to print
//
// Every adapter has:
//   kind, flavor {suggestion, html, replies}, fetchRefs(n, pr)
//   getPr(n)                -> { number, title, body, draft, baseSha, headSha, baseRef, headRef, url }
//   changedFiles(n)         -> [{ path, status, previous }]
//   diff(n)                 -> unified diff text, or null where the host has no endpoint (Azure DevOps)
//   summaryComments(n)      -> [{ id, body }]           (top-level PR comments)
//   createSummary(n, body)  -> id;  updateSummary(n, id, body, existing)
//   inlineBodies(n)         -> [body]                   (line comments already on the PR)
//   postInline(n, pr, [{ path, line, startLine, body }], text) -> { posted, skipped }
//   setStatus(n, pr, { conclusion: success|failure|neutral, title, summary, annotations })
//
// Hosts: github, gitlab, bitbucket (Cloud), bitbucket-server (Data Center/Server), azure-devops, gitea, forgejo.
import fs from 'node:fs';
import { spawnSync } from 'node:child_process';
import { githubHost } from './github.js';
import { gitlabHost } from './gitlab.js';
import { bitbucketCloudHost, bitbucketServerHost } from './bitbucket.js';
import { azureHost } from './azure.js';
import { giteaHost } from './gitea.js';

export const HOSTS = ['github', 'gitlab', 'bitbucket', 'bitbucket-server', 'azure-devops', 'gitea', 'forgejo'];
const ALIAS = { ghes: 'github', 'github-enterprise': 'github', 'bitbucket-cloud': 'bitbucket', 'bitbucket-datacenter': 'bitbucket-server', 'bitbucket-dc': 'bitbucket-server', azure: 'azure-devops', ado: 'azure-devops', 'azure-devops-server': 'azure-devops', codeberg: 'forgejo' };

export function normalizeHost(k) {
  if (!k) return null;
  const x = String(k).toLowerCase();
  return ALIAS[x] || (HOSTS.includes(x) ? x : null);
}

function readEvent(p) { try { return p ? JSON.parse(fs.readFileSync(p, 'utf8')) : null; } catch { return null; } }
const num = (x) => (x === undefined || x === null || x === '' || Number.isNaN(Number(x)) ? null : Number(x));

const TOKENS = { github: ['GITHUB_TOKEN', 'GH_TOKEN'], gitlab: ['GITLAB_TOKEN'], bitbucket: ['BITBUCKET_ACCESS_TOKEN'], 'azure-devops': ['SYSTEM_ACCESSTOKEN'], gitea: ['GITEA_TOKEN'], forgejo: ['FORGEJO_TOKEN', 'GITEA_TOKEN'] };

/** The same, with the token the GitHub CLI (`gh`) is signed in with when no variable gives one. */
export function withGhToken(d) {
  if (!d || d.token || d.kind !== 'github') return d;
  const host = d.server ? new URL(d.server).host : 'github.com';
  const r = spawnSync('gh', ['auth', 'token', '--hostname', host], { encoding: 'utf8', windowsHide: true, timeout: 20000 });
  return r.status === 0 && r.stdout.trim() ? { ...d, token: r.stdout.trim() } : d;
}

/** Parse a git remote URL into { kind, server, repo } (kind null when the host is not recognisable). */
export function parseRemote(url) {
  if (!url) return null;
  let u = String(url).trim().replace(/\.git$/, '');
  let host, path;
  const scp = /^(?:[^@/]+@)?([^:/]+):(?!\d+\/)(.+)$/.exec(u); // git@host:owner/repo
  if (scp && !/^[a-z+]+:\/\//i.test(u)) { host = scp[1]; path = scp[2]; } else {
    try { const p = new URL(u); host = p.host; path = p.pathname.replace(/^\//, ''); } catch { return null; }
  }
  const hn = host.replace(/:\d+$/, '').toLowerCase();
  const https = `https://${host.replace(/:\d+$/, '')}`;
  if (hn === 'github.com') return { kind: 'github', server: 'https://github.com', repo: path };
  if (hn === 'gitlab.com') return { kind: 'gitlab', server: 'https://gitlab.com', repo: path };
  if (hn === 'bitbucket.org') return { kind: 'bitbucket', server: 'https://bitbucket.org', repo: path };
  if (hn === 'codeberg.org') return { kind: 'forgejo', server: 'https://codeberg.org', repo: path };
  // Azure DevOps: https://dev.azure.com/org/project/_git/repo, git@ssh.dev.azure.com:v3/org/project/repo, https://org.visualstudio.com/project/_git/repo
  if (hn === 'dev.azure.com' || hn === 'ssh.dev.azure.com' || hn.endsWith('.visualstudio.com')) {
    const parts = path.replace(/^v3\//, '').split('/').filter((x) => x !== '_git');
    if (hn.endsWith('.visualstudio.com')) return { kind: 'azure-devops', server: `https://${hn.split('.')[0]}.visualstudio.com`, collection: `https://${hn}`, repo: parts.slice(-2).join('/') };
    const org = parts[0];
    return { kind: 'azure-devops', server: 'https://dev.azure.com', collection: `https://dev.azure.com/${org}`, repo: parts.slice(1, 3).join('/') };
  }
  // Azure DevOps Server: https://host/tfs/Collection/Project/_git/Repo
  if (/\/_git\//.test(path)) {
    const [before, name] = path.split('/_git/');
    const segs = before.split('/');
    return { kind: 'azure-devops', server: https, collection: `${https}/${segs.slice(0, -1).join('/')}`, repo: `${segs[segs.length - 1]}/${name}` };
  }
  // Bitbucket Data Center: https://host/scm/PROJ/repo or ssh://git@host:7999/proj/repo
  if (/^scm\//i.test(path) || /bitbucket/.test(hn) || /:7999$/.test(host)) {
    const p = path.replace(/^scm\//i, '').split('/');
    return { kind: 'bitbucket-server', server: https, repo: `${p[0].toUpperCase()}/${p[1]}` };
  }
  if (/gitlab/.test(hn)) return { kind: 'gitlab', server: https, repo: path };
  if (/forgejo/.test(hn)) return { kind: 'forgejo', server: https, repo: path };
  if (/gitea/.test(hn)) return { kind: 'gitea', server: https, repo: path };
  if (/github/.test(hn)) return { kind: 'github', server: https, repo: path };
  return { kind: null, server: https, repo: path };
}

/**
 * Work out the host, repository, pull request and token. Order: explicit WRKR_GIT_* settings,
 * then the CI system's own variables, then the git remote URL.
 */
export function detectHost(env = process.env, { remoteUrl = null, pr = null } = {}) {
  const forced = normalizeHost(env.WRKR_GIT_HOST);
  let d = null;
  // Gitea/Forgejo Actions also set GITHUB_ACTIONS=true, so they are checked first
  const giteaRunner = env.FORGEJO_ACTIONS || env.GITEA_ACTIONS || (env.GITHUB_ACTIONS && (env.FORGEJO_TOKEN || env.GITEA_TOKEN || env.GITEA_ACTIONS_RUNNER_VERSION || forced === 'gitea' || forced === 'forgejo'));
  if (giteaRunner) {
    const ev = readEvent(env.GITHUB_EVENT_PATH);
    d = { kind: forced === 'gitea' || forced === 'forgejo' ? forced : env.FORGEJO_ACTIONS || env.FORGEJO_TOKEN ? 'forgejo' : 'gitea', server: env.GITHUB_SERVER_URL, repo: env.GITHUB_REPOSITORY,
      number: num(ev?.pull_request?.number) ?? num(/refs\/pull\/(\d+)\//.exec(env.GITHUB_REF || '')?.[1]), token: env.FORGEJO_TOKEN || env.GITEA_TOKEN || env.GITHUB_TOKEN, source: 'ci' };
  } else if (env.GITHUB_ACTIONS) {
    const ev = readEvent(env.GITHUB_EVENT_PATH);
    d = { kind: 'github', api: env.GITHUB_API_URL || 'https://api.github.com', server: env.GITHUB_SERVER_URL, repo: env.GITHUB_REPOSITORY,
      number: num(ev?.pull_request?.number ?? ev?.issue?.number), token: env.GITHUB_TOKEN, source: 'ci' };
  } else if (env.GITLAB_CI) {
    d = { kind: 'gitlab', api: env.CI_API_V4_URL || (env.CI_SERVER_URL ? `${env.CI_SERVER_URL}/api/v4` : undefined), server: env.CI_SERVER_URL, repo: env.CI_MERGE_REQUEST_PROJECT_PATH || env.CI_PROJECT_PATH,
      number: num(env.CI_MERGE_REQUEST_IID), token: env.GITLAB_TOKEN, source: 'ci' };
  } else if (env.BITBUCKET_BUILD_NUMBER) {
    d = { kind: 'bitbucket', api: 'https://api.bitbucket.org/2.0', repo: env.BITBUCKET_REPO_FULL_NAME || (env.BITBUCKET_WORKSPACE && `${env.BITBUCKET_WORKSPACE}/${env.BITBUCKET_REPO_SLUG}`),
      number: num(env.BITBUCKET_PR_ID), token: env.BITBUCKET_ACCESS_TOKEN, source: 'ci' };
  } else if (env.TF_BUILD || env.SYSTEM_TEAMFOUNDATIONCOLLECTIONURI) {
    d = { kind: 'azure-devops', collection: env.SYSTEM_COLLECTIONURI || env.SYSTEM_TEAMFOUNDATIONCOLLECTIONURI, repo: env.SYSTEM_TEAMPROJECT && env.BUILD_REPOSITORY_NAME ? `${env.SYSTEM_TEAMPROJECT}/${env.BUILD_REPOSITORY_NAME}` : null,
      number: num(env.SYSTEM_PULLREQUEST_PULLREQUESTID), token: env.SYSTEM_ACCESSTOKEN, authType: 'bearer', source: 'ci' };
  }
  const remote = parseRemote(env.WRKR_GIT_REMOTE || remoteUrl);
  if (!d || (forced && forced !== d.kind)) {
    if (forced) d = { kind: forced, source: 'env', ...(remote && (remote.kind === forced || !remote.kind) ? { server: remote.server, repo: remote.repo, collection: remote.collection } : {}) };
    else if (remote?.kind) d = { kind: remote.kind, server: remote.server, repo: remote.repo, collection: remote.collection, source: 'remote' };
    else return null;
  }
  // explicit settings win
  if (env.WRKR_GIT_URL) {
    const u = env.WRKR_GIT_URL.replace(/\/$/, '');
    if (d.kind === 'azure-devops') d.collection = u;
    else d.server = u;
    if (d.kind === 'github') d.api = /api\.github\.com$|\/api\/v3$/.test(u) ? u : (/^https:\/\/github\.com$/.test(u) ? 'https://api.github.com' : `${u}/api/v3`);
    if (d.kind === 'gitlab') d.api = /\/api\/v4$/.test(u) ? u : `${u}/api/v4`;
    if (d.kind === 'bitbucket') d.api = /\/2\.0$/.test(u) ? u : 'https://api.bitbucket.org/2.0';
  }
  // Run by hand (the host known from the remote or WRKR_GIT_HOST): the token variable of that host.
  if (d.source !== 'ci') d.token = TOKENS[d.kind]?.map((k) => env[k]).find(Boolean);
  if (env.WRKR_GIT_REPO) d.repo = env.WRKR_GIT_REPO;
  if (pr ?? env.WRKR_PR) d.number = num(pr ?? env.WRKR_PR);
  if (env.WRKR_GIT_TOKEN) { d.token = env.WRKR_GIT_TOKEN; if (d.kind === 'azure-devops') d.authType = 'basic'; }
  if (env.WRKR_GIT_AUTH) d.authType = env.WRKR_GIT_AUTH;
  if (env.WRKR_GIT_USER) d.user = env.WRKR_GIT_USER;
  // defaults for the public clouds
  if (d.kind === 'github' && !d.api) d.api = d.server && !/github\.com$/.test(d.server) ? `${d.server}/api/v3` : 'https://api.github.com';
  if (d.kind === 'gitlab' && !d.api) d.api = `${d.server || 'https://gitlab.com'}/api/v4`;
  if (d.kind === 'bitbucket' && !d.api) d.api = 'https://api.bitbucket.org/2.0';
  if (d.kind === 'azure-devops' && !d.authType) d.authType = 'basic';
  return d;
}

export function describeHost(d) {
  if (!d) return 'no git host detected';
  const where = d.api || d.collection || d.server || '';
  return `${d.kind}${where ? ` (${where})` : ''}, ${d.repo || 'repository unknown'}${d.number ? `, #${d.number}` : ''}, token ${d.token ? 'set' : 'missing'}, from ${d.source}`;
}

export function createHost(d) {
  if (!d) throw new Error('no git host detected: run in CI, or set WRKR_GIT_HOST (github|gitlab|bitbucket|bitbucket-server|azure-devops|gitea|forgejo)');
  if (!d.repo) throw new Error(`${d.kind}: repository unknown; set WRKR_GIT_REPO`);
  switch (d.kind) {
    case 'github': return githubHost({ token: d.token, repo: d.repo, api: d.api });
    case 'gitlab': return gitlabHost({ token: d.token, repo: d.repo, api: d.api });
    case 'bitbucket': return bitbucketCloudHost({ token: d.token, user: d.user, repo: d.repo, api: d.api });
    case 'bitbucket-server': return bitbucketServerHost({ token: d.token, user: d.user, repo: d.repo, server: d.server });
    case 'azure-devops': return azureHost({ token: d.token, authType: d.authType, repo: d.repo, collection: d.collection });
    case 'gitea': case 'forgejo': return giteaHost({ token: d.token, repo: d.repo, server: d.server, kind: d.kind });
    default: throw new Error(`unsupported git host ${d.kind}`);
  }
}

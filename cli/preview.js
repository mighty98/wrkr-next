// Preview URLs of a pull request, found with no config, so accessibility, agent readiness and test &
// verify run on PRs out of the box. In order:
//   1. given: --url / WRKR_PREVIEW_URL (you set it)
//   2. GitHub deployments of the PR's head commit (Vercel, Netlify, Render, Cloudflare Pages, Railway
//      and most hosts post them): the newest successful status's environment_url; production
//      environments skipped
//   3. commit statuses and check runs whose link is a preview (Netlify's deploy-preview, *.vercel.app,
//      *.netlify.app, *.pages.dev, *.onrender.com …), and the Vercel/Netlify bots' PR comments
//   4. GitLab: CI_ENVIRONMENT_URL (review apps)
// The base: the same for the PR's base commit (a production deployment counts there), so test &
// verify compares the preview with what is live. Previews take a while to build: pending
// deployments are waited for (WRKR_PREVIEW_WAIT seconds, default 300 in CI).
import { readFileSync } from 'node:fs';

const PREVIEW_HOST = /^https:\/\/[^/]+\.(vercel\.app|netlify\.app|pages\.dev|onrender\.com|up\.railway\.app|fly\.dev|amplifyapp\.com|azurestaticapps\.net|surge\.sh|web\.app|firebaseapp\.com)(\/|$)/i;
const DASHBOARD = /^https:\/\/(vercel\.com|app\.netlify\.com|dash\.cloudflare\.com|dashboard\.render\.com)\//i;
const PROD = /^(production|prod|live)$/i;

/** The PR's head and base commits in CI: { repo, head, base, pr } (GitHub event payload, GitLab env). */
export function prContext(env = process.env, read = (p) => JSON.parse(readFileSync(p, 'utf8'))) {
  if (env.GITHUB_REPOSITORY) {
    let ev = null;
    try { if (env.GITHUB_EVENT_PATH) ev = read(env.GITHUB_EVENT_PATH); } catch { ev = null; }
    const pr = ev?.pull_request;
    return { host: 'github', repo: env.GITHUB_REPOSITORY, head: pr?.head?.sha ?? env.GITHUB_SHA ?? null, base: pr?.base?.sha ?? null, pr: pr?.number ?? null, api: env.GITHUB_API_URL || 'https://api.github.com' };
  }
  if (env.GITLAB_CI) return { host: 'gitlab', repo: env.CI_PROJECT_PATH, head: env.CI_COMMIT_SHA, base: env.CI_MERGE_REQUEST_DIFF_BASE_SHA ?? null, pr: env.CI_MERGE_REQUEST_IID ?? null };
  return null;
}

async function gh(fetchFn, ctx, token, path) {
  const r = await fetchFn(`${ctx.api}${path}`, { headers: { accept: 'application/vnd.github+json', 'x-github-api-version': '2022-11-28', ...(token ? { authorization: `Bearer ${token}` } : {}), 'user-agent': 'thewrkr' } });
  if (!r.ok) throw new Error(`GitHub ${path.split('?')[0]} answered ${r.status}`);
  return r.json();
}

/**
 * One commit's preview: { url, from, state } where state is 'ready' or 'pending' (url null), or null.
 * allowProduction: for the base, a production deployment is what is live.
 */
export async function deploymentFor(ctx, sha, { token, fetchFn = fetch, allowProduction = false } = {}) {
  const deps = await gh(fetchFn, ctx, token, `/repos/${ctx.repo}/deployments?sha=${sha}&per_page=30`);
  let pending = false;
  for (const d of [...deps].sort((a, b) => String(b.created_at).localeCompare(String(a.created_at)))) {
    if (!allowProduction && (PROD.test(d.environment ?? '') || d.production_environment)) continue;
    const st = await gh(fetchFn, ctx, token, `/repos/${ctx.repo}/deployments/${d.id}/statuses?per_page=10`);
    const latest = st[0];
    if (!latest) { pending = true; continue; }
    if (latest.state === 'success') {
      const url = latest.environment_url || (PREVIEW_HOST.test(latest.target_url ?? '') ? latest.target_url : null) || d.payload?.web_url || null;
      if (url) return { url, from: `GitHub deployment "${d.environment}"${d.creator?.login ? ` by ${d.creator.login}` : ''}`, state: 'ready' };
    } else if (['pending', 'queued', 'in_progress'].includes(latest.state)) pending = true;
  }
  // Commit statuses (Netlify: netlify/<site>/deploy-preview) and check runs with a preview link.
  try {
    const combined = await gh(fetchFn, ctx, token, `/repos/${ctx.repo}/commits/${sha}/status`);
    for (const s of combined.statuses ?? []) {
      if (s.state === 'success' && PREVIEW_HOST.test(s.target_url ?? '') && !DASHBOARD.test(s.target_url)) return { url: s.target_url, from: `commit status "${s.context}"`, state: 'ready' };
      if (s.state === 'pending' && /deploy|preview|vercel|netlify/i.test(s.context ?? '')) pending = true;
    }
  } catch { /* no access to statuses */ }
  try {
    const runs = await gh(fetchFn, ctx, token, `/repos/${ctx.repo}/commits/${sha}/check-runs?per_page=50`);
    for (const c of runs.check_runs ?? []) {
      const url = [c.details_url, c.output?.summary?.match(/https:\/\/\S+/)?.[0]?.replace(/[).,;]+$/, '')].find((u) => PREVIEW_HOST.test(u ?? ''));
      if (c.conclusion === 'success' && url) return { url: url.replace(/[).,]+$/, ''), from: `check run "${c.name}"`, state: 'ready' };
      if (c.status !== 'completed' && /deploy|preview|vercel|netlify|pages/i.test(c.name ?? '')) pending = true;
    }
  } catch { /* no access to checks */ }
  return pending ? { url: null, from: null, state: 'pending' } : null;
}

/** A preview link in the hosting bots' PR comments (Vercel's table, Netlify's "Deploy Preview"). */
export async function botComment(ctx, { token, fetchFn = fetch } = {}) {
  if (!ctx.pr) return null;
  const cs = await gh(fetchFn, ctx, token, `/repos/${ctx.repo}/issues/${ctx.pr}/comments?per_page=100`);
  for (const c of [...cs].reverse()) {
    if (!/\[bot\]$/.test(c.user?.login ?? '') && c.user?.type !== 'Bot') continue;
    const m = (c.body ?? '').match(/https:\/\/[^\s)"'<>\]]+/g)?.find((u) => PREVIEW_HOST.test(u) && !DASHBOARD.test(u));
    if (m) return { url: m, from: `${c.user.login}'s comment`, state: 'ready' };
  }
  return null;
}

/**
 * { head: url|null, base: url|null, notes: [] }. Given URLs win. wait: seconds to wait for a
 * pending preview; sleep and now are injectable for tests.
 */
export async function findPreviews({ env = process.env, fetchFn = fetch, wait = null, sleep = (ms) => new Promise((r) => setTimeout(r, ms)), read } = {}) {
  const notes = [];
  if (env.WRKR_PREVIEW_URL) return { head: env.WRKR_PREVIEW_URL, base: env.WRKR_BASE_URL || null, notes: ['preview: given'] };
  const ctx = prContext(env, read);
  if (!ctx) return { head: null, base: null, notes };
  if (ctx.host === 'gitlab') return { head: env.CI_ENVIRONMENT_URL || null, base: null, notes: env.CI_ENVIRONMENT_URL ? [`preview: GitLab environment ${env.CI_ENVIRONMENT_NAME ?? ''}`.trim()] : [] };
  const token = env.GITHUB_TOKEN || env.GH_TOKEN || null;
  if (!ctx.head) return { head: null, base: null, notes };
  const waitS = wait ?? Number(env.WRKR_PREVIEW_WAIT ?? (env.CI ? 300 : 0));
  const until = Date.now() + waitS * 1000;
  let head = null;
  try {
    for (;;) {
      head = await deploymentFor(ctx, ctx.head, { token, fetchFn });
      if (head?.state === 'ready') break;
      if (!head) { head = await botComment(ctx, { token, fetchFn }).catch(() => null); break; }
      if (Date.now() >= until) { notes.push(`preview: still being built after ${waitS} s`); head = null; break; }
      await sleep(15_000);
    }
  } catch (e) { notes.push(`preview: ${e.message}`); head = null; }
  let base = null;
  if (head?.url && ctx.base) {
    try { const b = await deploymentFor(ctx, ctx.base, { token, fetchFn, allowProduction: true }); if (b?.state === 'ready') base = b; } catch { /* the base is optional */ }
  }
  if (head?.url) notes.push(`preview: ${head.url} (${head.from})`);
  if (base?.url) notes.push(`base: ${base.url} (${base.from})`);
  return { head: head?.url ?? null, base: base?.url ?? null, notes };
}

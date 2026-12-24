// GitLab (gitlab.com and self-managed): merge requests, notes, diff discussions, commit statuses.
// The CI job token cannot write notes, so CI needs a project access token (Reporter is not enough:
// Developer, scope `api`) in GITLAB_TOKEN or WRKR_GIT_TOKEN.
import { client, enc } from './http.js';

export function gitlabHost({ token, repo, api = 'https://gitlab.com/api/v4' }) {
  if (!token) throw new Error('no GitLab token: set GITLAB_TOKEN or WRKR_GIT_TOKEN to a project access token with the api scope (CI_JOB_TOKEN cannot post comments)');
  const c = client({ base: api.replace(/\/$/, ''), auth: { token }, name: 'GitLab' });
  const P = `/projects/${enc(repo)}`;
  const MR = (n) => `${P}/merge_requests/${n}`;
  async function paginate(url) {
    const out = [];
    for (let page = 1; page < 50; page++) {
      const items = await c.req('GET', `${url}${url.includes('?') ? '&' : '?'}per_page=100&page=${page}`);
      out.push(...items);
      if (items.length < 100) break;
    }
    return out;
  }
  let refs = null; // diff_refs of the MR, needed for positions
  return {
    kind: 'gitlab', repo, req: c.req,
    flavor: { suggestion: 'gitlab', html: true, replies: false },
    fetchRefs: (n) => [`merge-requests/${n}/head`],
    async getPr(n) {
      const mr = await c.req('GET', MR(n));
      refs = mr.diff_refs || { base_sha: null, start_sha: null, head_sha: mr.sha };
      return { number: mr.iid, title: mr.title, body: mr.description || '', draft: !!(mr.draft ?? mr.work_in_progress), baseSha: refs.base_sha, headSha: refs.head_sha || mr.sha, baseRef: mr.target_branch, headRef: mr.source_branch, url: mr.web_url };
    },
    async changedFiles(n) {
      return (await paginate(`${MR(n)}/diffs`)).map((d) => ({ path: d.new_path, status: d.new_file ? 'added' : d.deleted_file ? 'removed' : d.renamed_file ? 'renamed' : 'modified', previous: d.renamed_file ? d.old_path : null }));
    },
    async diff(n) {
      const files = await paginate(`${MR(n)}/diffs`);
      return files.map((d) => `diff --git a/${d.old_path} b/${d.new_path}\n--- ${d.new_file ? '/dev/null' : `a/${d.old_path}`}\n+++ ${d.deleted_file ? '/dev/null' : `b/${d.new_path}`}\n${d.diff}`).join('');
    },
    async summaryComments(n) {
      return (await paginate(`${MR(n)}/notes?sort=asc`)).filter((x) => !x.system).map((x) => ({ id: x.id, body: x.body || '' }));
    },
    async updateSummary(n, id, body) { await c.req('PUT', `${MR(n)}/notes/${id}`, { body }); },
    async createSummary(n, body) { return (await c.req('POST', `${MR(n)}/notes`, { body })).id; },
    async inlineBodies(n) {
      const out = [];
      for (const d of await paginate(`${MR(n)}/discussions`)) for (const x of d.notes || []) if (x.position) out.push(x.body || '');
      return out;
    },
    async postInline(n, pr, comments) {
      if (!refs) await this.getPr(n);
      let posted = 0;
      for (const x of comments) {
        const position = { position_type: 'text', base_sha: refs.base_sha, start_sha: refs.start_sha, head_sha: refs.head_sha, new_path: x.path, old_path: x.oldPath || x.path, new_line: x.line };
        try { await c.req('POST', `${MR(n)}/discussions`, { body: x.body, position }); posted++; } catch (e) { console.log(`comment skipped: ${e.message}`); }
      }
      return { posted, skipped: comments.length - posted };
    },
    async setStatus(n, pr, s) {
      // GitLab statuses have no "neutral": findings below the gate pass, with the count in the description
      try {
        await c.req('POST', `${P}/statuses/${pr.headSha}`, { state: s.conclusion === 'failure' ? 'failed' : 'success', name: s.name || 'wrkr review', description: s.title.slice(0, 255), ...(pr.url ? { target_url: pr.url } : {}) });
      } catch (e) { console.log(`commit status not set (${e.message})`); }
    },
  };
}

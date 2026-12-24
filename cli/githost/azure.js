// Azure DevOps Services (dev.azure.com) and Azure DevOps Server. Git REST API 7.0 (Server 2022+).
// Summary and inline comments are PR threads; the pass/fail is a PR status that a branch policy can require.
// In Pipelines, map the build token: `env: SYSTEM_ACCESSTOKEN: $(System.AccessToken)` and give the
// build service "Contribute to pull requests" on the repository.
import { client, enc } from './http.js';

const V = 'api-version=7.0';

export function azureHost({ token, authType = 'bearer', repo, collection }) {
  if (!token) throw new Error('no Azure DevOps token: map SYSTEM_ACCESSTOKEN in the pipeline, or set WRKR_GIT_TOKEN to a PAT (Code: read & write)');
  if (!collection) throw new Error('Azure DevOps needs the organization/collection URL: SYSTEM_COLLECTIONURI in Pipelines, or WRKR_GIT_URL');
  const [project, name] = repo.split('/');
  const base = `${collection.replace(/\/$/, '')}/${enc(project)}/_apis/git/repositories/${enc(name)}`;
  const c = client({ base, auth: authType === 'basic' ? { type: 'basic', user: '', token } : { token }, name: 'Azure DevOps' });
  const PR = (n) => `/pullRequests/${n}`;
  const q = (u) => `${u}${u.includes('?') ? '&' : '?'}${V}`;
  async function threads(n) { return (await c.req('GET', q(`${PR(n)}/threads`))).value || []; }
  return {
    kind: 'azure-devops', repo, req: c.req,
    flavor: { suggestion: 'github', html: false, replies: false },
    fetchRefs: (n) => [`refs/pull/${n}/merge`],
    async getPr(n) {
      const pr = await c.req('GET', q(PR(n)));
      return { number: pr.pullRequestId, title: pr.title, body: pr.description || '', draft: !!pr.isDraft, baseSha: pr.lastMergeTargetCommit?.commitId, headSha: pr.lastMergeSourceCommit?.commitId, baseRef: pr.targetRefName, headRef: pr.sourceRefName, url: pr.repository?.webUrl ? `${pr.repository.webUrl}/pullrequest/${pr.pullRequestId}` : null };
    },
    async changedFiles(n) {
      const its = (await c.req('GET', q(`${PR(n)}/iterations`))).value || [];
      if (!its.length) return [];
      const last = its[its.length - 1].id;
      const ch = await c.req('GET', q(`${PR(n)}/iterations/${last}/changes?$top=2000`));
      return (ch.changeEntries || []).filter((e) => e.item?.path && !e.item.isFolder).map((e) => ({ path: e.item.path.replace(/^\//, ''), status: String(e.changeType || 'edit'), previous: e.originalPath ? e.originalPath.replace(/^\//, '') : null }));
    },
    diff: async () => null, // no unified-diff endpoint: the runner diffs with git
    async summaryComments(n) {
      return (await threads(n)).filter((t) => !t.threadContext && t.comments?.length).map((t) => ({ id: `${t.id}:${t.comments[0].id}`, body: t.comments[0].content || '' }));
    },
    async updateSummary(n, id, body) {
      const [tid, cid] = String(id).split(':');
      await c.req('PATCH', q(`${PR(n)}/threads/${tid}/comments/${cid}`), { content: body });
    },
    async createSummary(n, body) {
      // closed: the summary never blocks "all comments resolved" policies
      const t = await c.req('POST', q(`${PR(n)}/threads`), { comments: [{ parentCommentId: 0, content: body, commentType: 1 }], status: 'closed' });
      return `${t.id}:${t.comments?.[0]?.id ?? 1}`;
    },
    async inlineBodies(n) { return (await threads(n)).filter((t) => t.threadContext).flatMap((t) => (t.comments || []).map((x) => x.content || '')); },
    async postInline(n, pr, comments) {
      let posted = 0;
      for (const x of comments) {
        const threadContext = { filePath: `/${x.path}`, rightFileStart: { line: x.startLine || x.line, offset: 1 }, rightFileEnd: { line: x.line, offset: 1 } };
        try { await c.req('POST', q(`${PR(n)}/threads`), { comments: [{ parentCommentId: 0, content: x.body, commentType: 1 }], status: 'active', threadContext }); posted++; } catch (e) { console.log(`comment skipped: ${e.message}`); }
      }
      return { posted, skipped: comments.length - posted };
    },
    async setStatus(n, pr, s) {
      try {
        await c.req('POST', q(`${PR(n)}/statuses`), { state: s.conclusion === 'failure' ? 'failed' : 'succeeded', description: s.title.slice(0, 255), context: { name: s.key || 'wrkr-review', genre: 'thewrkr' }, ...(pr.url ? { targetUrl: pr.url } : {}) });
      } catch (e) { console.log(`pull request status not set (${e.status === 403 ? 'give the build service "Contribute to pull requests"' : e.message})`); }
    },
  };
}

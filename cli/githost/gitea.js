// Gitea and Forgejo (API v1). Reviews with line comments, issue comments for the summary, commit statuses.
// Neither renders ```suggestion blocks in a released version we could confirm, so fixes are shown as
// code to copy (set WRKR_SUGGESTIONS=github on a server that renders them).
import { client } from './http.js';

export function giteaHost({ token, repo, server, kind = 'gitea' }) {
  if (!token) throw new Error(`no ${kind === 'forgejo' ? 'Forgejo' : 'Gitea'} token: set GITEA_TOKEN / FORGEJO_TOKEN or WRKR_GIT_TOKEN`);
  if (!server) throw new Error('Gitea/Forgejo needs the server address: GITHUB_SERVER_URL in Actions, or WRKR_GIT_URL');
  const c = client({ base: `${server.replace(/\/$/, '')}/api/v1`, auth: { type: 'token', token }, name: kind === 'forgejo' ? 'Forgejo' : 'Gitea' });
  const R = `/repos/${repo}`;
  async function paginate(url) {
    const out = [];
    for (let page = 1; page < 50; page++) {
      const items = await c.req('GET', `${url}${url.includes('?') ? '&' : '?'}limit=50&page=${page}`);
      out.push(...(items || []));
      if (!items || items.length < 50) break;
    }
    return out;
  }
  return {
    kind, repo, req: c.req,
    flavor: { suggestion: process.env.WRKR_SUGGESTIONS === 'github' ? 'github' : 'plain', html: true, replies: false },
    fetchRefs: (n) => [`pull/${n}/head`],
    async getPr(n) {
      const pr = await c.req('GET', `${R}/pulls/${n}`);
      return { number: pr.number, title: pr.title, body: pr.body || '', draft: !!pr.draft || /^(WIP|\[WIP\]|Draft)\b/i.test(pr.title || ''), baseSha: pr.merge_base || pr.base?.sha, headSha: pr.head?.sha, baseRef: pr.base?.ref, headRef: pr.head?.ref, url: pr.html_url };
    },
    async changedFiles(n) { return (await paginate(`${R}/pulls/${n}/files`)).map((f) => ({ path: f.filename, status: f.status, previous: f.previous_filename || null })); },
    diff: (n) => c.text(`${R}/pulls/${n}.diff`),
    async summaryComments(n) { return (await paginate(`${R}/issues/${n}/comments`)).map((x) => ({ id: x.id, body: x.body || '' })); },
    async updateSummary(n, id, body) { await c.req('PATCH', `${R}/issues/comments/${id}`, { body }); },
    async createSummary(n, body) { return (await c.req('POST', `${R}/issues/${n}/comments`, { body })).id; },
    async inlineBodies(n) {
      const out = [];
      for (const rv of await paginate(`${R}/pulls/${n}/reviews`)) {
        if (!rv.comments_count) continue;
        for (const x of (await c.req('GET', `${R}/pulls/${n}/reviews/${rv.id}/comments`)) || []) out.push(x.body || '');
      }
      return out;
    },
    async postInline(n, pr, comments, summaryText) {
      const list = comments.map((x) => ({ path: x.path, body: x.body, new_position: x.line }));
      try {
        await c.req('POST', `${R}/pulls/${n}/reviews`, { commit_id: pr.headSha, event: 'COMMENT', body: summaryText, comments: list });
        return { posted: list.length, skipped: 0 };
      } catch (e) {
        console.log(`batch review failed (${e.message}); posting one by one`);
        let posted = 0;
        for (const x of list) {
          try { await c.req('POST', `${R}/pulls/${n}/reviews`, { commit_id: pr.headSha, event: 'COMMENT', body: '', comments: [x] }); posted++; } catch (e2) { console.log(`comment skipped: ${e2.message}`); }
        }
        return { posted, skipped: list.length - posted };
      }
    },
    async setStatus(n, pr, s) {
      try {
        await c.req('POST', `${R}/statuses/${pr.headSha}`, { state: s.conclusion === 'failure' ? 'failure' : s.conclusion === 'neutral' ? 'warning' : 'success', context: s.name || 'wrkr review', description: s.title.slice(0, 255), ...(pr.url ? { target_url: pr.url } : {}) });
      } catch (e) { console.log(`commit status not set (${e.message})`); }
    },
  };
}

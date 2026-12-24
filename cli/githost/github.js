// GitHub (github.com and Enterprise Server). REST v3; check runs for the status.
import { client, enc } from './http.js';

export function githubHost({ token, repo, api = 'https://api.github.com' }) {
  if (!token) throw new Error('no GitHub token: set GITHUB_TOKEN (or WRKR_GIT_TOKEN)');
  const c = client({ base: api.replace(/\/$/, ''), auth: { token }, accept: 'application/vnd.github+json', headers: { 'x-github-api-version': '2022-11-28' }, name: 'GitHub' });
  const R = `/repos/${repo}`;
  async function paginate(url) {
    const out = [];
    for (let page = 1; page < 20; page++) {
      const items = await c.req('GET', `${url}${url.includes('?') ? '&' : '?'}per_page=100&page=${page}`);
      out.push(...items);
      if (items.length < 100) break;
    }
    return out;
  }
  return {
    kind: 'github', repo, req: c.req,
    flavor: { suggestion: 'github', html: true, replies: true },
    fetchRefs: (n) => [`pull/${n}/head`],
    async getPr(n) {
      const pr = await c.req('GET', `${R}/pulls/${n}`);
      return { number: pr.number, title: pr.title, body: pr.body || '', draft: !!pr.draft, baseSha: pr.base.sha, headSha: pr.head.sha, baseRef: pr.base.ref, headRef: pr.head.ref, url: pr.html_url };
    },
    async changedFiles(n) {
      return (await paginate(`${R}/pulls/${n}/files`)).map((f) => ({ path: f.filename, status: f.status, previous: f.previous_filename || null }));
    },
    diff: (n) => c.text(`${R}/pulls/${n}`, { accept: 'application/vnd.github.diff' }),
    async summaryComments(n) {
      return (await paginate(`${R}/issues/${n}/comments`)).map((x) => ({ id: x.id, body: x.body || '' }));
    },
    async updateSummary(n, id, body) { await c.req('PATCH', `${R}/issues/comments/${id}`, { body }); },
    async createSummary(n, body) { return (await c.req('POST', `${R}/issues/${n}/comments`, { body })).id; },
    async inlineBodies(n) { return (await paginate(`${R}/pulls/${n}/comments`)).map((x) => x.body || ''); },
    // comments: [{ path, line, startLine?, body }]
    async postInline(n, pr, comments, summaryText) {
      const shape = (x) => ({ path: x.path, line: x.line, side: 'RIGHT', ...(x.startLine ? { start_line: x.startLine, start_side: 'RIGHT' } : {}), body: x.body });
      const list = comments.map(shape);
      try {
        await c.req('POST', `${R}/pulls/${n}/reviews`, { commit_id: pr.headSha, event: 'COMMENT', body: summaryText, comments: list });
        return { posted: list.length, skipped: 0 };
      } catch (e) {
        console.log(`batch review failed (${e.message}); posting one by one`);
        let posted = 0;
        for (const x of comments) {
          // a suggestion must lie inside the changed lines; where it does not, the comment goes without it
          for (const y of x.plain ? [x, x.plain] : [x]) {
            try { await c.req('POST', `${R}/pulls/${n}/comments`, { commit_id: pr.headSha, ...shape(y) }); posted++; break; } catch (e2) { if (y !== x || !x.plain) console.log(`comment skipped: ${e2.message}`); }
          }
        }
        return { posted, skipped: list.length - posted };
      }
    },
    // status: { conclusion: success|failure|neutral, title, summary, annotations: [{path,startLine,endLine,level,title,message}] }
    async setStatus(n, pr, s) {
      try {
        await c.req('POST', `${R}/check-runs`, {
          name: s.name || 'wrkr review', head_sha: pr.headSha, status: 'completed', conclusion: s.conclusion,
          output: {
            title: s.title.slice(0, 250), summary: s.summary.slice(0, 60000),
            annotations: s.annotations.slice(0, 50).map((a) => ({ path: a.path, start_line: a.startLine, end_line: a.endLine, annotation_level: a.level === 'high' ? 'failure' : 'warning', title: a.title.slice(0, 250), message: a.message.slice(0, 64000) })),
          },
        });
      } catch (e) { console.log(`check run not created (${e.status === 403 ? 'add `checks: write` permission' : e.message})`); }
    },
  };
}

export { enc };

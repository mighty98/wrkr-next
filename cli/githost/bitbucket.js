// Bitbucket Cloud (bitbucket.org, REST 2.0) and Bitbucket Data Center / Server (REST 1.0).
// Status: a build status (what merge checks count) plus a Code Insights report with annotations.
// Bitbucket shows HTML as text, so hidden markers are Markdown link-reference definitions.
import { client, enc } from './http.js';

const SEV = { critical: 'CRITICAL', high: 'HIGH', medium: 'MEDIUM', low: 'LOW' };

// ---------------------------------------------------------------- Cloud
export function bitbucketCloudHost({ token, user, repo, api = 'https://api.bitbucket.org/2.0' }) {
  if (!token) throw new Error('no Bitbucket token: set WRKR_GIT_TOKEN to a repository access token (pull requests: write, repositories: read)');
  // Access tokens are Bearer; an API token / app password needs the account (WRKR_GIT_USER) and Basic
  const c = client({ base: api.replace(/\/$/, ''), auth: user ? { type: 'basic', user, token } : { token }, name: 'Bitbucket' });
  const R = `/repositories/${repo}`;
  const PR = (n) => `${R}/pullrequests/${n}`;
  async function paginate(url) {
    const out = [];
    let next = `${url}${url.includes('?') ? '&' : '?'}pagelen=100`;
    for (let i = 0; next && i < 50; i++) {
      const page = await c.req('GET', next);
      out.push(...(page.values || []));
      next = page.next || null;
    }
    return out;
  }
  return {
    kind: 'bitbucket', repo, req: c.req,
    flavor: { suggestion: 'plain', html: false, replies: false },
    fetchRefs: (n, pr) => (pr?.headRef ? [pr.headRef] : []),
    async getPr(n) {
      const pr = await c.req('GET', PR(n));
      // Bitbucket gives 12-character hashes here; the status APIs want full ones
      const full = async (h) => (h && h.length < 40 ? (await c.req('GET', `${R}/commit/${h}`).catch(() => null))?.hash || h : h);
      return { number: pr.id, title: pr.title, body: pr.description || '', draft: !!pr.draft, baseSha: await full(pr.destination?.commit?.hash), headSha: await full(pr.source?.commit?.hash), baseRef: pr.destination?.branch?.name, headRef: pr.source?.branch?.name, url: pr.links?.html?.href };
    },
    async changedFiles(n) {
      return (await paginate(`${PR(n)}/diffstat`)).map((d) => ({ path: (d.new || d.old)?.path, status: d.status, previous: d.status === 'renamed' ? d.old?.path : null }));
    },
    diff: (n) => c.text(`${PR(n)}/diff`),
    async summaryComments(n) {
      return (await paginate(`${PR(n)}/comments`)).filter((x) => !x.inline && !x.deleted).map((x) => ({ id: x.id, body: x.content?.raw || '' }));
    },
    async updateSummary(n, id, body) { await c.req('PUT', `${PR(n)}/comments/${id}`, { content: { raw: body } }); },
    async createSummary(n, body) { return (await c.req('POST', `${PR(n)}/comments`, { content: { raw: body } })).id; },
    async inlineBodies(n) { return (await paginate(`${PR(n)}/comments`)).filter((x) => x.inline).map((x) => x.content?.raw || ''); },
    async postInline(n, pr, comments) {
      let posted = 0;
      for (const x of comments) {
        try { await c.req('POST', `${PR(n)}/comments`, { content: { raw: x.body }, inline: { path: x.path, to: x.line } }); posted++; } catch (e) { console.log(`comment skipped: ${e.message}`); }
      }
      return { posted, skipped: comments.length - posted };
    },
    async setStatus(n, pr, s) {
      const C = `${R}/commit/${pr.headSha}`;
      try {
        await c.req('POST', `${C}/statuses/build`, { key: s.key || 'wrkr-review', name: s.name || 'wrkr review', state: s.conclusion === 'failure' ? 'FAILED' : 'SUCCESSFUL', description: s.title.slice(0, 255), url: pr.url || `https://bitbucket.org/${repo}` });
      } catch (e) { console.log(`build status not set (${e.message})`); }
      try {
        await c.req('PUT', `${C}/reports/${s.key || 'wrkr-review'}`, { title: s.name || 'wrkr review', details: s.title.slice(0, 2000), report_type: 'BUG', reporter: 'the wrkr', result: s.conclusion === 'failure' ? 'FAILED' : 'PASSED', data: [{ title: 'Findings', type: 'NUMBER', value: s.annotations.length }] });
        if (s.annotations.length) {
          await c.req('POST', `${C}/reports/${s.key || 'wrkr-review'}/annotations`, s.annotations.slice(0, 100).map((a, i) => ({ external_id: a.id || `wrkr-${i}`, annotation_type: 'BUG', summary: a.title.slice(0, 450), details: a.message.slice(0, 2000), path: a.path, line: a.startLine, severity: SEV[a.severity] || 'MEDIUM' })));
        }
      } catch (e) { console.log(`Code Insights report not created (${e.message})`); }
    },
  };
}

// ------------------------------------------------------- Data Center / Server
export function bitbucketServerHost({ token, user, repo, server }) {
  if (!token) throw new Error('no Bitbucket token: set WRKR_GIT_TOKEN to an HTTP access token with repository write');
  if (!server) throw new Error('Bitbucket Data Center needs its address: set WRKR_GIT_URL (e.g. https://bitbucket.example.com)');
  const root = server.replace(/\/$/, '');
  const c = client({ base: root, auth: user ? { type: 'basic', user, token } : { token }, name: 'Bitbucket' });
  const [project, slug] = repo.split('/');
  const R = `/rest/api/1.0/projects/${enc(project)}/repos/${enc(slug)}`;
  const PR = (n) => `${R}/pull-requests/${n}`;
  async function paginate(url) {
    const out = [];
    let start = 0;
    for (let i = 0; i < 50; i++) {
      const page = await c.req('GET', `${url}${url.includes('?') ? '&' : '?'}limit=500&start=${start}`);
      out.push(...(page.values || []));
      if (page.isLastPage !== false) break;
      start = page.nextPageStart;
    }
    return out;
  }
  async function comments(n) {
    return (await paginate(`${PR(n)}/activities`)).filter((a) => a.action === 'COMMENTED' && a.comment).map((a) => ({ ...a.comment, anchored: !!a.commentAnchor || !!a.comment.anchor }));
  }
  let fromHash = null, toHash = null;
  return {
    kind: 'bitbucket-server', repo, req: c.req,
    // Data Center 8.x renders ```suggestion blocks with an "Apply suggestion" button
    flavor: { suggestion: 'github', html: false, replies: false },
    fetchRefs: (n) => [`refs/pull-requests/${n}/from`],
    async getPr(n) {
      const pr = await c.req('GET', PR(n));
      fromHash = pr.fromRef?.latestCommit; toHash = pr.toRef?.latestCommit;
      return { number: pr.id, title: pr.title, body: pr.description || '', draft: !!pr.draft, baseSha: toHash, headSha: fromHash, baseRef: pr.toRef?.displayId, headRef: pr.fromRef?.displayId, url: pr.links?.self?.[0]?.href };
    },
    async changedFiles(n) {
      return (await paginate(`${PR(n)}/changes`)).map((x) => ({ path: x.path?.toString, status: String(x.type || '').toLowerCase(), previous: x.srcPath?.toString || null }));
    },
    diff: (n) => c.text(`${PR(n)}.diff`),
    async summaryComments(n) { return (await comments(n)).filter((x) => !x.anchored).map((x) => ({ id: x.id, body: x.text || '', version: x.version })); },
    async updateSummary(n, id, body, existing) {
      // edits need the comment's current version
      const version = existing?.version ?? (await c.req('GET', `${PR(n)}/comments/${id}`)).version;
      await c.req('PUT', `${PR(n)}/comments/${id}`, { text: body, version });
    },
    async createSummary(n, body) { return (await c.req('POST', `${PR(n)}/comments`, { text: body })).id; },
    async inlineBodies(n) { return (await comments(n)).filter((x) => x.anchored).map((x) => x.text || ''); },
    async postInline(n, pr, list) {
      let posted = 0;
      for (const x of list) {
        let ok = false;
        for (const lineType of ['ADDED', 'CONTEXT']) {
          try {
            await c.req('POST', `${PR(n)}/comments`, { text: x.body, anchor: { path: x.path, line: x.line, lineType, fileType: 'TO', diffType: 'EFFECTIVE', fromHash: pr.baseSha || toHash, toHash: pr.headSha || fromHash } });
            ok = true; break;
          } catch (e) { if (lineType === 'CONTEXT') console.log(`comment skipped: ${e.message}`); }
        }
        if (ok) posted++;
      }
      return { posted, skipped: list.length - posted };
    },
    async setStatus(n, pr, s) {
      try {
        await c.req('POST', `/rest/build-status/1.0/commits/${pr.headSha}`, { key: s.key || 'wrkr-review', name: s.name || 'wrkr review', state: s.conclusion === 'failure' ? 'FAILED' : 'SUCCESSFUL', description: s.title.slice(0, 255), url: pr.url || root });
      } catch (e) { console.log(`build status not set (${e.message})`); }
      const I = `/rest/insights/1.0/projects/${enc(project)}/repos/${enc(slug)}/commits/${pr.headSha}/reports/${s.key || 'wrkr-review'}`;
      try {
        await c.req('PUT', I, { title: s.name || 'wrkr review', details: s.title.slice(0, 2000), reporter: 'the wrkr', result: s.conclusion === 'failure' ? 'FAIL' : 'PASS', data: [{ title: 'Findings', type: 'NUMBER', value: s.annotations.length }] });
        if (s.annotations.length) {
          await c.req('POST', `${I}/annotations`, { annotations: s.annotations.slice(0, 1000).map((a, i) => ({ externalId: a.id || `wrkr-${i}`, path: a.path, line: a.startLine, message: `${a.title}: ${a.message}`.slice(0, 2000), severity: a.severity === 'critical' || a.severity === 'high' ? 'HIGH' : a.severity === 'medium' ? 'MEDIUM' : 'LOW', type: 'BUG' })) });
        }
      } catch (e) { console.log(`Code Insights report not created (${e.message})`); }
    },
  };
}

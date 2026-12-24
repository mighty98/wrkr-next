// A local HTTP server that speaks the parts of each git host's REST API the adapters use,
// shaped after each host's public API reference. It keeps PR state (comments, line comments,
// statuses) so tests can check upsert-in-place and no duplicates. No real host is contacted.
import http from 'node:http';

export const TOKEN = 'mock-token-not-a-secret-0123456789';

export function prState({ number = 7, title = 't', body = '', baseSha, headSha, files = [], diff = '' }) {
  return { pr: { number, title, body, baseSha, headSha, files, diff }, summaries: [], inline: [], statuses: [], reports: [], annotations: [], calls: [], authFail: [] };
}

const json = (res, status, x) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(x === undefined ? '' : JSON.stringify(x)); };
const text = (res, s) => { res.writeHead(200, { 'content-type': 'text/plain' }); res.end(s); };

// expected Authorization header per host
const AUTH = {
  github: `Bearer ${TOKEN}`,
  gitlab: `Bearer ${TOKEN}`,
  bitbucket: `Bearer ${TOKEN}`,
  'bitbucket-server': `Bearer ${TOKEN}`,
  'azure-devops': `Basic ${Buffer.from(`:${TOKEN}`).toString('base64')}`,
  gitea: `token ${TOKEN}`,
};

function routes(host, S) {
  const P = S.pr;
  let nextId = 100;
  const id = () => nextId++;
  const page = (arr, q, sizeKey, pageKey) => { const n = +(q.get(sizeKey) || 30), p = +(q.get(pageKey) || 1); return arr.slice((p - 1) * n, p * n); };
  switch (host) {
    case 'github': return [
      ['GET', /^\/repos\/o\/r\/pulls\/7$/, (req, res) => req.headers.accept === 'application/vnd.github.diff' ? text(res, P.diff) : json(res, 200, { number: 7, title: P.title, body: P.body, draft: false, html_url: 'http://x/o/r/pull/7', head: { sha: P.headSha, ref: 'feature' }, base: { sha: P.baseSha, ref: 'main' } })],
      ['GET', /^\/repos\/o\/r\/pulls\/7\/files$/, (req, res, q) => json(res, 200, page(P.files.map((f) => ({ filename: f, status: 'modified' })), q, 'per_page', 'page'))],
      ['GET', /^\/repos\/o\/r\/issues\/7\/comments$/, (req, res, q) => json(res, 200, page(S.summaries, q, 'per_page', 'page'))],
      ['POST', /^\/repos\/o\/r\/issues\/7\/comments$/, (req, res, q, b) => { const c = { id: id(), body: b.body }; S.summaries.push(c); json(res, 201, c); }],
      ['PATCH', /^\/repos\/o\/r\/issues\/comments\/(\d+)$/, (req, res, q, b, m) => { const c = S.summaries.find((x) => x.id === +m[1]); c.body = b.body; json(res, 200, c); }],
      ['GET', /^\/repos\/o\/r\/pulls\/7\/comments$/, (req, res, q) => json(res, 200, page(S.inline, q, 'per_page', 'page'))],
      ['POST', /^\/repos\/o\/r\/pulls\/7\/reviews$/, (req, res, q, b) => { for (const c of b.comments) S.inline.push({ id: id(), path: c.path, line: c.line, start_line: c.start_line, body: c.body }); json(res, 200, { id: id() }); }],
      ['POST', /^\/repos\/o\/r\/check-runs$/, (req, res, q, b) => { S.statuses.push({ state: b.conclusion, sha: b.head_sha, name: b.name }); S.annotations.push(...b.output.annotations); json(res, 201, { id: id() }); }],
    ];
    case 'gitlab': return [
      ['GET', /^\/api\/v4\/projects\/g%2Fr\/merge_requests\/7$/, (req, res) => json(res, 200, { iid: 7, title: P.title, description: P.body, draft: false, sha: P.headSha, source_branch: 'feature', target_branch: 'main', web_url: 'http://x/g/r/-/merge_requests/7', diff_refs: { base_sha: P.baseSha, start_sha: P.baseSha, head_sha: P.headSha } })],
      ['GET', /^\/api\/v4\/projects\/g%2Fr\/merge_requests\/7\/diffs$/, (req, res, q) => json(res, 200, page(P.files.map((f) => ({ old_path: f, new_path: f, new_file: false, deleted_file: false, renamed_file: false, diff: P.diff.split(`+++ b/${f}\n`)[1]?.split('\ndiff --git')[0] + '\n' })), q, 'per_page', 'page'))],
      ['GET', /^\/api\/v4\/projects\/g%2Fr\/merge_requests\/7\/notes$/, (req, res, q) => json(res, 200, page([...S.summaries.map((x) => ({ ...x, system: false })), { id: 1, body: 'added 1 commit', system: true }], q, 'per_page', 'page'))],
      ['POST', /^\/api\/v4\/projects\/g%2Fr\/merge_requests\/7\/notes$/, (req, res, q, b) => { const c = { id: id(), body: b.body }; S.summaries.push(c); json(res, 201, c); }],
      ['PUT', /^\/api\/v4\/projects\/g%2Fr\/merge_requests\/7\/notes\/(\d+)$/, (req, res, q, b, m) => { const c = S.summaries.find((x) => x.id === +m[1]); c.body = b.body; json(res, 200, c); }],
      ['GET', /^\/api\/v4\/projects\/g%2Fr\/merge_requests\/7\/discussions$/, (req, res, q) => json(res, 200, page(S.inline.map((x) => ({ id: `d${x.id}`, notes: [{ id: x.id, body: x.body, position: x.position }] })), q, 'per_page', 'page'))],
      ['POST', /^\/api\/v4\/projects\/g%2Fr\/merge_requests\/7\/discussions$/, (req, res, q, b) => {
        const p = b.position;
        if (!p || p.position_type !== 'text' || p.head_sha !== P.headSha || p.base_sha !== P.baseSha || !p.start_sha || !p.new_line) return json(res, 400, { message: '400 Bad request - position is invalid' });
        S.inline.push({ id: id(), path: p.new_path, line: p.new_line, body: b.body, position: p }); json(res, 201, { id: 'd' });
      }],
      ['POST', /^\/api\/v4\/projects\/g%2Fr\/statuses\/([0-9a-f]{40})$/, (req, res, q, b, m) => { S.statuses.push({ state: b.state, sha: m[1], name: b.name }); json(res, 201, { id: id() }); }],
    ];
    case 'bitbucket': {
      const short = (s) => s.slice(0, 12);
      const vals = (arr, q) => ({ values: arr.slice(0, +(q.get('pagelen') || 10)), pagelen: +(q.get('pagelen') || 10) });
      return [
        ['GET', /^\/2\.0\/repositories\/w\/r\/pullrequests\/7$/, (req, res) => json(res, 200, { id: 7, title: P.title, description: P.body, draft: false, source: { commit: { hash: short(P.headSha) }, branch: { name: 'feature' } }, destination: { commit: { hash: short(P.baseSha) }, branch: { name: 'main' } }, links: { html: { href: 'http://x/w/r/pull-requests/7' } } })],
        ['GET', /^\/2\.0\/repositories\/w\/r\/commit\/([0-9a-f]{7,40})$/, (req, res, q, b, m) => { const h = [P.headSha, P.baseSha].find((x) => x.startsWith(m[1])); return h ? json(res, 200, { hash: h }) : json(res, 404, { error: { message: 'no such commit' } }); }],
        ['GET', /^\/2\.0\/repositories\/w\/r\/pullrequests\/7\/diffstat$/, (req, res, q) => json(res, 200, vals(P.files.map((f) => ({ status: 'modified', old: { path: f }, new: { path: f } })), q))],
        ['GET', /^\/2\.0\/repositories\/w\/r\/pullrequests\/7\/diff$/, (req, res) => text(res, P.diff)],
        ['GET', /^\/2\.0\/repositories\/w\/r\/pullrequests\/7\/comments$/, (req, res, q) => json(res, 200, vals([...S.summaries.map((x) => ({ id: x.id, content: { raw: x.body } })), ...S.inline.map((x) => ({ id: x.id, content: { raw: x.body }, inline: { path: x.path, to: x.line } }))], q))],
        ['POST', /^\/2\.0\/repositories\/w\/r\/pullrequests\/7\/comments$/, (req, res, q, b) => {
          const c = { id: id(), body: b.content.raw };
          if (b.inline) S.inline.push({ ...c, path: b.inline.path, line: b.inline.to }); else S.summaries.push(c);
          json(res, 201, { id: c.id });
        }],
        ['PUT', /^\/2\.0\/repositories\/w\/r\/pullrequests\/7\/comments\/(\d+)$/, (req, res, q, b, m) => { S.summaries.find((x) => x.id === +m[1]).body = b.content.raw; json(res, 200, {}); }],
        ['POST', /^\/2\.0\/repositories\/w\/r\/commit\/([0-9a-f]{40})\/statuses\/build$/, (req, res, q, b, m) => { if (!b.url) return json(res, 400, { error: { message: 'url required' } }); S.statuses.push({ state: b.state, sha: m[1], name: b.key }); json(res, 201, {}); }],
        ['PUT', /^\/2\.0\/repositories\/w\/r\/commit\/([0-9a-f]{40})\/reports\/([\w-]+)$/, (req, res, q, b) => { S.reports.push(b); json(res, 200, b); }],
        ['POST', /^\/2\.0\/repositories\/w\/r\/commit\/([0-9a-f]{40})\/reports\/([\w-]+)\/annotations$/, (req, res, q, b) => { S.annotations.push(...b); json(res, 200, b); }],
      ];
    }
    case 'bitbucket-server': {
      const R = '\\/rest\\/api\\/1\\.0\\/projects\\/PRJ\\/repos\\/r\\/pull-requests\\/7';
      const paged = (arr, q) => { const start = +(q.get('start') || 0), limit = +(q.get('limit') || 25); const values = arr.slice(start, start + limit); return { values, isLastPage: start + limit >= arr.length, nextPageStart: start + limit }; };
      return [
        ['GET', new RegExp(`^${R}$`), (req, res) => json(res, 200, { id: 7, title: P.title, description: P.body, fromRef: { latestCommit: P.headSha, displayId: 'feature' }, toRef: { latestCommit: P.baseSha, displayId: 'main' }, links: { self: [{ href: 'http://x/projects/PRJ/repos/r/pull-requests/7' }] } })],
        ['GET', new RegExp(`^${R}/changes$`), (req, res, q) => json(res, 200, paged(P.files.map((f) => ({ path: { toString: f }, type: 'MODIFY' })), q))],
        ['GET', new RegExp(`^${R}\\.diff$`), (req, res) => text(res, P.diff)],
        ['GET', new RegExp(`^${R}/activities$`), (req, res, q) => json(res, 200, paged([...S.summaries.map((x) => ({ action: 'COMMENTED', comment: { id: x.id, text: x.body, version: x.version } })), ...S.inline.map((x) => ({ action: 'COMMENTED', comment: { id: x.id, text: x.body, version: 0, anchor: x.anchor }, commentAnchor: x.anchor })), { action: 'OPENED' }], q))],
        ['POST', new RegExp(`^${R}/comments$`), (req, res, q, b) => {
          const c = { id: id(), body: b.text, version: 0 };
          if (b.anchor) { if (b.anchor.lineType !== 'ADDED' || b.anchor.fileType !== 'TO') return json(res, 409, { errors: [{ message: 'line not in diff' }] }); S.inline.push({ ...c, path: b.anchor.path, line: b.anchor.line, anchor: b.anchor }); } else S.summaries.push(c);
          json(res, 201, { id: c.id, version: 0 });
        }],
        ['PUT', new RegExp(`^${R}/comments/(\\d+)$`), (req, res, q, b, m) => { const c = S.summaries.find((x) => x.id === +m[1]); if (b.version !== c.version) return json(res, 409, { errors: [{ message: 'stale version' }] }); c.body = b.text; c.version++; json(res, 200, { id: c.id, version: c.version }); }],
        ['POST', /^\/rest\/build-status\/1\.0\/commits\/([0-9a-f]{40})$/, (req, res, q, b, m) => { S.statuses.push({ state: b.state, sha: m[1], name: b.key }); json(res, 204); }],
        ['PUT', /^\/rest\/insights\/1\.0\/projects\/PRJ\/repos\/r\/commits\/([0-9a-f]{40})\/reports\/([\w-]+)$/, (req, res, q, b) => { S.reports.push(b); json(res, 200, b); }],
        ['POST', /^\/rest\/insights\/1\.0\/projects\/PRJ\/repos\/r\/commits\/([0-9a-f]{40})\/reports\/([\w-]+)\/annotations$/, (req, res, q, b) => { S.annotations.push(...b.annotations); json(res, 204); }],
      ];
    }
    case 'azure-devops': {
      const R = '\\/org\\/proj\\/_apis\\/git\\/repositories\\/repo\\/pullRequests\\/7';
      const need = (q, res) => { if (q.get('api-version') !== '7.0') { json(res, 400, { message: 'api-version missing' }); return false; } return true; };
      return [
        ['GET', new RegExp(`^${R}$`), (req, res, q) => need(q, res) && json(res, 200, { pullRequestId: 7, title: P.title, description: P.body, isDraft: false, lastMergeSourceCommit: { commitId: P.headSha }, lastMergeTargetCommit: { commitId: P.baseSha }, sourceRefName: 'refs/heads/feature', targetRefName: 'refs/heads/main', repository: { webUrl: 'http://x/org/proj/_git/repo' } })],
        ['GET', new RegExp(`^${R}/iterations$`), (req, res, q) => need(q, res) && json(res, 200, { value: [{ id: 1 }, { id: 2 }] })],
        ['GET', new RegExp(`^${R}/iterations/2/changes$`), (req, res, q) => need(q, res) && json(res, 200, { changeEntries: P.files.map((f) => ({ changeType: 'edit', item: { path: `/${f}` } })) })],
        ['GET', new RegExp(`^${R}/threads$`), (req, res, q) => need(q, res) && json(res, 200, { value: [...S.summaries.map((x) => ({ id: x.id, comments: [{ id: 1, content: x.body }] })), ...S.inline.map((x) => ({ id: x.id, threadContext: x.ctx, comments: [{ id: 1, content: x.body }] }))] })],
        ['POST', new RegExp(`^${R}/threads$`), (req, res, q, b) => {
          if (!need(q, res)) return;
          const c = { id: id(), body: b.comments[0].content, status: b.status };
          if (b.threadContext) { const t = b.threadContext; if (!t.filePath.startsWith('/') || !t.rightFileStart?.line) return json(res, 400, { message: 'bad thread context' }); S.inline.push({ ...c, ctx: t, path: t.filePath.slice(1), line: t.rightFileEnd.line }); } else S.summaries.push(c);
          json(res, 200, { id: c.id, comments: [{ id: 1 }] });
        }],
        ['PATCH', new RegExp(`^${R}/threads/(\\d+)/comments/1$`), (req, res, q, b, m) => { if (!need(q, res)) return; S.summaries.find((x) => x.id === +m[1]).body = b.content; json(res, 200, {}); }],
        ['POST', new RegExp(`^${R}/statuses$`), (req, res, q, b) => { if (!need(q, res)) return; S.statuses.push({ state: b.state, name: b.context.name }); json(res, 200, {}); }],
      ];
    }
    case 'gitea': {
      const R = '\\/api\\/v1\\/repos\\/o\\/r';
      const pg = (arr, q) => page(arr, q, 'limit', 'page');
      return [
        ['GET', new RegExp(`^${R}/pulls/7$`), (req, res) => json(res, 200, { number: 7, title: P.title, body: P.body, draft: false, html_url: 'http://x/o/r/pulls/7', merge_base: P.baseSha, head: { sha: P.headSha, ref: 'feature' }, base: { sha: 'f'.repeat(40), ref: 'main' } })],
        ['GET', new RegExp(`^${R}/pulls/7/files$`), (req, res, q) => json(res, 200, pg(P.files.map((f) => ({ filename: f, status: 'changed' })), q))],
        ['GET', new RegExp(`^${R}/pulls/7\\.diff$`), (req, res) => text(res, P.diff)],
        ['GET', new RegExp(`^${R}/issues/7/comments$`), (req, res, q) => json(res, 200, pg(S.summaries, q))],
        ['POST', new RegExp(`^${R}/issues/7/comments$`), (req, res, q, b) => { const c = { id: id(), body: b.body }; S.summaries.push(c); json(res, 201, c); }],
        ['PATCH', new RegExp(`^${R}/issues/comments/(\\d+)$`), (req, res, q, b, m) => { S.summaries.find((x) => x.id === +m[1]).body = b.body; json(res, 200, {}); }],
        ['GET', new RegExp(`^${R}/pulls/7/reviews$`), (req, res, q) => json(res, 200, pg(S.inline.length ? [{ id: 1, comments_count: S.inline.length }] : [], q))],
        ['GET', new RegExp(`^${R}/pulls/7/reviews/1/comments$`), (req, res) => json(res, 200, S.inline)],
        ['POST', new RegExp(`^${R}/pulls/7/reviews$`), (req, res, q, b) => { for (const c of b.comments) { if (!c.new_position) return json(res, 422, { message: 'new_position required' }); S.inline.push({ id: id(), path: c.path, line: c.new_position, body: c.body }); } json(res, 200, { id: 1 }); }],
        ['POST', new RegExp(`^${R}/statuses/([0-9a-f]{40})$`), (req, res, q, b, m) => { S.statuses.push({ state: b.state, sha: m[1], name: b.context }); json(res, 201, {}); }],
      ];
    }
    default: throw new Error(host);
  }
}

/** Start a mock for one host. Returns { url, state, close }. */
export async function startMock(host, state) {
  const table = routes(host === 'forgejo' ? 'gitea' : host, state);
  const server = http.createServer((req, res) => {
    // No kept-alive sockets: fetch's pool never holds a connection a closed mock (or one that timed
    // it out under load) has already dropped, which showed up as a random "fetch failed".
    res.setHeader('connection', 'close');
    let raw = '';
    req.on('data', (d) => { raw += d; });
    req.on('end', () => {
      const u = new URL(req.url, 'http://mock');
      const pathOnly = req.url.split('?')[0].replace(/^\/api\/v3(?=\/)/, ''); // keep %2F as sent (GitLab project paths); GitHub Enterprise's prefix is dropped
      const body = raw ? JSON.parse(raw) : null;
      state.calls.push({ method: req.method, path: pathOnly, body });
      if (req.headers.authorization !== AUTH[host === 'forgejo' ? 'gitea' : host]) { state.authFail.push(pathOnly); return json(res, 401, { message: 'unauthorized' }); }
      for (const [m, re, fn] of table) {
        const match = re.exec(pathOnly);
        if (m === req.method && match) return fn(req, res, u.searchParams, body, match);
      }
      json(res, 404, { message: `mock: no route ${req.method} ${pathOnly}` });
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const url = `http://127.0.0.1:${server.address().port}`;
  // Close kept-alive sockets too, so a later mock on a reused port never meets a stale connection.
  return { url, state, close: () => new Promise((r) => { server.close(r); server.closeAllConnections(); }) };
}

// A local stand-in for the RealWorld ("Conduit") API, for the vue-realworld app: fixed data, no state between requests,
// so base and head of a case always see the same answers (a write answers as if it was done, and
// is forgotten). Test sign-in: demo@example.invalid / demo-pass (any password works; it is a stub).
//   node trial/verify/api.mjs [port=3999]
import { createServer } from 'node:http';

const PORT = Number(process.argv[2] ?? process.env.STUB_PORT ?? 3999);
const T0 = '2026-11-02T10:00:00.000Z';
const users = {
  demo: { username: 'demo', bio: 'I test things.', image: null },
  ada: { username: 'ada', bio: 'Writes about engines.', image: null },
  linus: { username: 'linus', bio: null, image: null },
};
const profile = (u, following = false) => ({ ...users[u], following });
const ART = [
  ['how-to-train-your-dragon', 'How to train your dragon', 'Ever wonder how?', 'It takes a **Jacobian**.\n\nFirst, find a dragon.', ['dragons', 'training'], 'ada', 12],
  ['the-difference-engine', 'The difference engine', 'Tables without errors', 'Babbage designed it in 1822.', ['history', 'engines'], 'ada', 7],
  ['git-for-everyone', 'Git for everyone', 'Commits, branches, merges', 'A branch is a pointer.', ['git', 'training'], 'linus', 31],
  ['kernel-notes', 'Kernel notes', 'Scheduling in practice', 'The scheduler picks the next task.', ['kernel'], 'linus', 0],
  ['testing-in-the-real-world', 'Testing in the real world', 'What breaks, and why', 'Most bugs live at the edges.', ['testing', 'training'], 'demo', 3],
  ['a-quiet-article', 'A quiet article', 'Nothing much here', 'Short.', [], 'demo', 1],
].map(([slug, title, description, body, tagList, author, favoritesCount], i) => ({
  slug, title, description, body, tagList, favoritesCount, favorited: slug === 'git-for-everyone',
  createdAt: new Date(Date.parse(T0) - i * 86400000).toISOString(), updatedAt: T0, author: profile(author, author === 'ada'),
}));
const comments = { 'how-to-train-your-dragon': [{ id: 1, body: 'Great read.', createdAt: T0, updatedAt: T0, author: profile('linus') }, { id: 2, body: 'Which dragon?', createdAt: T0, updatedAt: T0, author: profile('demo') }] };
const TOKEN = 'stub-token-demo';
const me = { email: 'demo@example.invalid', token: TOKEN, ...users.demo };

const send = (res, code, body) => { res.writeHead(code, { 'content-type': 'application/json', 'access-control-allow-origin': '*', 'access-control-allow-headers': 'authorization, content-type', 'access-control-allow-methods': 'GET, POST, PUT, DELETE, OPTIONS', connection: 'close' }); res.end(body === undefined ? '' : JSON.stringify(body)); };
const page = (list, q) => { const limit = Number(q.get('limit') ?? 20), offset = Number(q.get('offset') ?? 0); return { articles: list.slice(offset, offset + limit), articlesCount: list.length }; };

createServer((req, res) => {
  let raw = '';
  req.on('data', (d) => { raw += d; });
  req.on('end', () => {
    if (req.method === 'OPTIONS') return send(res, 204);
    const u = new URL(req.url, 'http://stub');
    const p = u.pathname.replace(/\/+$/, '');
    const body = raw ? (() => { try { return JSON.parse(raw); } catch { return {}; } })() : {};
    const authed = (req.headers.authorization ?? '').includes(TOKEN);
    const art = (slug) => ART.find((a) => a.slug === slug);
    let m;
    if (p === '/api/tags') return send(res, 200, { tags: [...new Set(ART.flatMap((a) => a.tagList))] });
    if (p === '/api/articles' && req.method === 'GET') {
      let list = ART;
      if (u.searchParams.get('tag')) list = list.filter((a) => a.tagList.includes(u.searchParams.get('tag')));
      if (u.searchParams.get('author')) list = list.filter((a) => a.author.username === u.searchParams.get('author'));
      if (u.searchParams.get('favorited')) list = list.filter((a) => a.favorited);
      return send(res, 200, page(list, u.searchParams));
    }
    if (p === '/api/articles/feed') return authed ? send(res, 200, page(ART.filter((a) => a.author.following), u.searchParams)) : send(res, 401, { errors: { token: ['is missing'] } });
    if (p === '/api/articles' && req.method === 'POST') {
      const a = body.article ?? {};
      if (!a.title) return send(res, 422, { errors: { title: ["can't be blank"] } });
      return send(res, 201, { article: { slug: String(a.title).toLowerCase().replace(/[^a-z0-9]+/g, '-'), title: a.title, description: a.description ?? '', body: a.body ?? '', tagList: a.tagList ?? [], favorited: false, favoritesCount: 0, createdAt: T0, updatedAt: T0, author: profile('demo') } });
    }
    if ((m = /^\/api\/articles\/([^/]+)\/favorite$/.exec(p))) {
      const a = art(m[1]); if (!a) return send(res, 404, { errors: { article: ['not found'] } });
      const on = req.method === 'POST';
      return send(res, 200, { article: { ...a, favorited: on, favoritesCount: a.favoritesCount + (on === a.favorited ? 0 : on ? 1 : -1) } });
    }
    if ((m = /^\/api\/articles\/([^/]+)\/comments$/.exec(p))) {
      if (req.method === 'POST') return send(res, 200, { comment: { id: 99, body: body.comment?.body ?? '', createdAt: T0, updatedAt: T0, author: profile('demo') } });
      return send(res, 200, { comments: comments[m[1]] ?? [] });
    }
    if ((m = /^\/api\/articles\/([^/]+)\/comments\/\d+$/.exec(p))) return send(res, 200, {});
    if ((m = /^\/api\/articles\/([^/]+)$/.exec(p))) {
      const a = art(m[1]);
      if (req.method === 'DELETE') return send(res, 200, {});
      if (req.method === 'PUT') return send(res, 200, { article: { ...(a ?? {}), ...(body.article ?? {}) } });
      return a ? send(res, 200, { article: a }) : send(res, 404, { errors: { article: ['not found'] } });
    }
    if ((m = /^\/api\/profiles\/([^/]+)\/follow$/.exec(p))) return users[m[1]] ? send(res, 200, { profile: profile(m[1], req.method === 'POST') }) : send(res, 404, {});
    if ((m = /^\/api\/profiles\/([^/]+)$/.exec(p))) return users[m[1]] ? send(res, 200, { profile: profile(m[1], m[1] === 'ada') }) : send(res, 404, { errors: { profile: ['not found'] } });
    if (p === '/api/users/login') return body.user?.email === me.email ? send(res, 200, { user: me }) : send(res, 422, { errors: { 'email or password': ['is invalid'] } });
    if (p === '/api/users') return body.user?.email ? send(res, 201, { user: { ...me, username: body.user.username ?? 'new', email: body.user.email } }) : send(res, 422, { errors: { email: ["can't be blank"] } });
    if (p === '/api/user') return authed ? send(res, 200, { user: req.method === 'PUT' ? { ...me, ...(body.user ?? {}) } : me }) : send(res, 401, { errors: { token: ['is missing'] } });
    send(res, 404, { errors: { path: [`no stub for ${req.method} ${p}`] } });
  });
}).listen(PORT, '127.0.0.1', () => console.log(`conduit stub on http://localhost:${PORT}`));

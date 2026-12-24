// One small HTTP client for every git host. The token only ever goes into the
// Authorization header: never into a URL, a log line or an error message.

const CONN_ERRORS = new Set(['ECONNREFUSED', 'ECONNRESET', 'EPIPE', 'ETIMEDOUT', 'UND_ERR_SOCKET', 'UND_ERR_CONNECT_TIMEOUT', 'UND_ERR_CLOSED']);

export class HostError extends Error {
  constructor(message, status) { super(message); this.status = status; }
}

export function client({ base, auth, accept = 'application/json', headers = {}, name = 'git host' }) {
  const authHeader = auth ? authValue(auth) : null;
  async function raw(method, url, body, { text = false, extra = {} } = {}) {
    const full = url.startsWith('http') ? url : `${base}${url}`;
    const h = { accept: text ? 'text/plain' : accept, 'user-agent': 'wrkr-review', ...headers, ...extra };
    if (authHeader) h.authorization = authHeader;
    if (body !== undefined && body !== null) h['content-type'] = 'application/json';
    const init = { method, headers: h, body: body !== undefined && body !== null ? JSON.stringify(body) : undefined, redirect: 'follow' };
    let res;
    try { res = await fetch(full, init); } catch (e) {
      // A connection that failed before any answer (refused, reset, a pooled socket the server had
      // already closed): try once more. Reads always; writes only when the request cannot have arrived.
      const code = e?.cause?.code ?? e?.code;
      const safe = method === 'GET' || method === 'HEAD' ? CONN_ERRORS.has(code) : ['ECONNREFUSED', 'UND_ERR_CONNECT_TIMEOUT', 'UND_ERR_SOCKET'].includes(code);
      if (!safe) throw e;
      await new Promise((r) => setTimeout(r, 250));
      res = await fetch(full, init);
    }
    const t = await res.text();
    if (!res.ok) {
      let msg = t.slice(0, 200);
      try { const j = JSON.parse(t); msg = j.message || j.error?.message || j.error || j.errors?.[0]?.message || msg; if (typeof msg !== 'string') msg = JSON.stringify(msg).slice(0, 200); } catch { /* not JSON */ }
      throw new HostError(`${name} ${method} ${stripQuery(full)} -> ${res.status}: ${msg}`, res.status);
    }
    if (text) return t;
    return t ? JSON.parse(t) : null;
  }
  return {
    req: (method, url, body) => raw(method, url, body),
    text: (url, extra) => raw('GET', url, null, { text: true, extra }),
    raw,
  };
}

function authValue(a) {
  if (a.type === 'basic') return `Basic ${Buffer.from(`${a.user ?? ''}:${a.token}`).toString('base64')}`;
  if (a.type === 'token') return `token ${a.token}`; // Gitea/Forgejo's documented form
  return `Bearer ${a.token}`;
}

function stripQuery(u) { const i = u.indexOf('?'); return i < 0 ? u : u.slice(0, i); }

export const enc = encodeURIComponent;

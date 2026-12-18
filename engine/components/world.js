// The data a page shows, at the page's own fetch: answers are recorded,
// tainted (every chosen field gets a marker the page can be searched for), or
// set (risky values, empty lists, error answers). Wrapping fetch in the page
// works wherever the data comes from: a server, the state engine's mocks, or a
// service worker in the page (MSW), which page.route never sees.
//
//   await context.addInitScript(WORLD_SCRIPT, config)
//   config: { storage: { localStorage: { k: v } },
//             taint: { [endpoint]: { [path]: { k, kind: 'text' | 'url' | 'date' | 'num' } } },
//             set:   { [endpoint]: { [path]: { value } } },
//             answer: { [endpoint]: { status } | { empty: true } } }
//   window.__wrkrWorld.rec: { [endpoint]: { status, list, total, leaves: { [path]: { type, n, samples } } } }
//
// endpoint: method and path with id segments as :id ("GET /products/:id");
// path: the field in the JSON answer, arrays as [] ("[].customer.avatar").

export const MARK = (k) => `zq${k}q`;
export const MARK_RE = /zq(\d+)q/g;
// Taint values that are not strings (found in the page's text).
export const YEAR0 = 1901;
export const NUM0 = 7001;

export const endpointOf = (method, url) => {
  const u = new URL(url, 'http://x');
  const path = u.pathname.split('/').map((s) => (/^\d+$|^[0-9a-f]{8}-[0-9a-f-]{27,}$|^[0-9a-f]{24}$/i.test(s) ? ':id' : s)).join('/');
  return `${method.toUpperCase()} ${path}`;
};

export function WORLD_SCRIPT(config) {
  const W = (window.__wrkrWorld = { rec: {}, applied: {} });
  for (const [area, kv] of Object.entries(config.storage ?? {})) {
    try { for (const [k, v] of Object.entries(kv)) window[area].setItem(k, v); } catch {}
  }
  const ID_SEG = /^\d+$|^[0-9a-f]{8}-[0-9a-f-]{27,}$|^[0-9a-f]{24}$/i;
  const endpointOf = (method, url) => {
    const u = new URL(url, location.href);
    return `${method.toUpperCase()} ${u.pathname.split('/').map((s) => (ID_SEG.test(s) ? ':id' : s)).join('/')}`;
  };
  // Every leaf of a JSON value: [path, value, parent, key].
  const leaves = (v, path, out, parent, key) => {
    if (Array.isArray(v)) { v.forEach((x, i) => leaves(x, `${path}[]`, out, v, i)); if (!v.length) out.push([`${path}[]`, undefined, v, -1]); return out; }
    if (v && typeof v === 'object') { for (const [k, x] of Object.entries(v)) leaves(x, path ? `${path}.${k}` : k, out, v, k); return out; }
    out.push([path, v, parent, key]);
    return out;
  };
  const record = (ep, status, body, headers) => {
    const r = (W.rec[ep] ??= { status, list: Array.isArray(body), total: null, leaves: {} });
    r.status = status;
    const range = headers.get('content-range');
    if (range) r.total = Number(range.split('/').pop());
    for (const [path, v] of leaves(body, '', [], null, null)) {
      if (v === undefined) continue;
      const l = (r.leaves[path] ??= { type: v === null ? 'null' : typeof v, n: 0, samples: [] });
      l.n++;
      if (l.type === 'null' && v !== null) l.type = typeof v;
      if (l.samples.length < 8 && !l.samples.includes(v)) l.samples.push(v);
    }
  };
  const MARK = (k) => `zq${k}q`;
  const tainted = (v, t) => {
    if (t.kind === 'url') return typeof v === 'string' ? `${v}${v.includes('?') ? '&' : '?'}${MARK(t.k)}` : v;
    if (t.kind === 'date') return typeof v === 'string' ? v.replace(/^\d{4}/, String(1901 + t.k)) : v;
    if (t.kind === 'num') return typeof v === 'number' ? 7001 + t.k : v;
    return typeof v === 'string' ? `${v}${MARK(t.k)}` : v;
  };
  const change = (ep, body) => {
    const taint = config.taint?.[ep], set = config.set?.[ep];
    if (!taint && !set) return body;
    let n = 0;
    for (const [path, v, parent, key] of leaves(body, '', [], null, null)) {
      if (!parent || key === -1) continue;
      if (taint?.[path]) { parent[key] = tainted(v, taint[path]); n++; }
      if (set?.[path]) { parent[key] = set[path].value; n++; }
    }
    W.applied[ep] = (W.applied[ep] ?? 0) + n;
    return body;
  };
  const original = window.fetch;
  window.fetch = async function (input, init) {
    const method = init?.method ?? input?.method ?? 'GET';
    const url = String(input?.url ?? input);
    let ep;
    try { ep = endpointOf(method, url); } catch { return original.apply(this, arguments); }
    const answer = config.answer?.[ep];
    if (answer?.status) {
      W.applied[ep] = (W.applied[ep] ?? 0) + 1;
      return new Response(JSON.stringify({ message: 'Internal Server Error' }), { status: answer.status, headers: { 'content-type': 'application/json' } });
    }
    const res = await original.apply(this, arguments);
    if (!/json/.test(res.headers.get('content-type') ?? '')) return res;
    let body;
    try { body = await res.clone().json(); } catch { return res; }
    record(ep, res.status, body, res.headers);
    const headers = new Headers(res.headers);
    if (answer?.empty && Array.isArray(body)) {
      W.applied[ep] = (W.applied[ep] ?? 0) + 1;
      body = [];
      if (headers.has('content-range')) headers.set('content-range', headers.get('content-range').replace(/\d+-\d+\/\d+$/, '*/0'));
      if (headers.has('x-total-count')) headers.set('x-total-count', '0');
    } else body = change(ep, body);
    return new Response(JSON.stringify(body), { status: res.status, statusText: res.statusText, headers });
  };
}

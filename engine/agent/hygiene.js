// What an agent meets after the front door: redirects, the app's own REST API,
// the MCP server's error model and auth, and auth.md / pricing.md. Each check
// has the shape of the site checks (site.js). All requests are GET, except the
// MCP probes, which POST JSON-RPC to the endpoint the site itself advertises
// (initialize, a call to a tool that does not exist, an unknown method, and a
// body that is not JSON). Nothing signs in, nothing is written.

import { ours, own as fixed, together } from '../secrets/index.js';

const ok = (r) => r.status >= 200 && r.status < 300;
const isHtml = (r) => /text\/html/i.test(r.headers['content-type'] ?? '') || /^\s*<(!doctype html|html)/i.test(r.text ?? '');
const parse = (t) => { try { return JSON.parse(t); } catch { return undefined; } };
const short = (s, n = 100) => (String(s).length > n ? ours`${String(s).slice(0, n)}…` : String(s));
const mean = (xs) => xs.reduce((a, b) => a + b, 0) / xs.length;
const statusOf = (score) => (score >= 0.999 ? 'pass' : score <= 0.001 ? 'fail' : 'partial');
const check = (id, layer, title, weight, ora) => ({ id, layer, title, weight, ora, evidence: [] });
const STATIC_FILE = /[.](m?js|css|map|png|jpe?g|gif|svg|webp|ico|woff2?|ttf|html?|webmanifest|txt)$/i;

// A sign-in page, by its address.
export const LOGIN_PATH = /\/(log-?in|sign-?in|sign_in|signon|auth(enticate)?|sso|session\/new|users\/sign_in|account\/login|oauth2?\/authorize)(\/|\?|#|$|\.)/i;

// ---- redirects ----

// Follows redirects one hop at a time, up to `max`, and says how it ended.
export async function followRedirects(http, url, max = 10) {
  const hops = [];
  const seen = new Set([url]);
  let cur = url;
  for (let i = 0; i < max; i++) {
    const r = await http(cur, { redirect: 'manual', headers: { accept: 'text/html' } });
    const loc = r.headers?.location;
    if (!(r.status >= 300 && r.status < 400) || !loc) return { hops, final: cur, status: r.status, error: r.error ?? null };
    let next;
    try { next = new URL(loc, cur).href; } catch { return { hops, final: cur, status: r.status, error: ours`bad Location "${short(loc, 60)}"` }; }
    hops.push({ from: cur, to: next, status: r.status });
    if (seen.has(next)) return { hops, final: next, loop: true };
    seen.add(next);
    cur = next;
  }
  return { hops, final: cur, tooMany: true };
}

const chainText = (f) => together([f.hops[0]?.from, ...f.hops.map((h) => ours`${h.status} -> ${h.to}`)].filter(Boolean), ' ') || ours`${f.final} (no redirect)`;
const toggleSlash = (u) => { const x = new URL(u); x.pathname = x.pathname.endsWith('/') ? x.pathname.replace(/\/+$/, '') || '/' : `${x.pathname}/`; return x.href; };

// paths: pages the run reached (their paths); advertised: links the site tells
// agents about (llms.txt, the sitemap), which should not end at a sign-in page.
export async function redirectCheck(base, http, { startPath = '/', paths = [], advertised = [] } = {}) {
  const c = check('redirects', 'access', ours('Redirects are short, loop-free and do not hide content behind a sign-in'), 2, ['redirect-chains', 'https-redirect', 'trailing-slash', 'docs-auth-gate']);
  const at = (p) => new URL(p, base).href;
  const parts = [];
  // 1. The start page: at most two hops, no loop.
  const start = await followRedirects(http, at(startPath));
  c.evidence.push(ours`start page: ${chainText(start)}${start.loop ? fixed(' (a loop)') : start.tooMany ? fixed(' (more than 10 hops)') : ''}`);
  if (!start.loop && !start.tooMany && !start.hops.length && !start.status) { c.status = 'na'; c.score = null; c.evidence.push(ours`the site did not answer (${start.error})`); return c; }
  parts.push(start.loop || start.tooMany ? 0 : start.hops.length <= 2 ? 1 : start.hops.length <= 4 ? 0.5 : 0);
  if (start.hops.some((h) => LOGIN_PATH.test(new URL(h.to).pathname))) c.evidence.push(ours('the start page sends a signed-out visitor to a sign-in page (an app\'s right; the oauth check says how an agent gets in)'));
  const temp = start.hops.filter((h) => h.status === 302 || h.status === 307);
  if (temp.length && !start.hops.some((h) => LOGIN_PATH.test(new URL(h.to).pathname))) c.evidence.push(ours`temporary redirects (${temp.map((h) => h.status).join(', ')}) on the start page: agents and caches cannot keep the new address`);
  // 2. http -> https, in one permanent hop (only for an https site).
  if (new URL(base).protocol === 'https:') {
    const plain = await followRedirects(http, `http://${new URL(base).host}${startPath}`);
    if (!plain.hops.length && !plain.status) c.evidence.push(ours`http://: no answer (${plain.error}): not scored`);
    else {
      const first = plain.hops[0];
      const upgraded = first && new URL(first.to).protocol === 'https:';
      parts.push(!upgraded || plain.loop || plain.tooMany ? 0 : plain.hops.length <= 2 ? 1 : 0.5);
      c.evidence.push(ours`http://: ${chainText(plain)}${upgraded ? '' : fixed(' (served over plain http, not sent to https)')}`);
    }
  } else c.evidence.push(ours`${new URL(base).protocol}// site: the https upgrade is not checked`);
  // 3. Trailing slash: the other spelling of a page settles in one hop, with no loop.
  const own = [...new Set(paths.map((p) => { try { const u = new URL(p, base); return u.origin === new URL(base).origin && u.pathname !== '/' ? u.origin + u.pathname : null; } catch { return null; } }).filter(Boolean))].slice(0, 3);
  if (own.length) {
    const res = await Promise.all(own.map((u) => followRedirects(http, toggleSlash(u))));
    const s = res.map((f) => (f.loop || f.tooMany ? 0 : f.hops.length <= 1 ? 1 : 0.5));
    parts.push(mean(s));
    for (const [i, f] of res.entries()) c.evidence.push(ours`slash variant ${toggleSlash(own[i])}: ${f.loop ? fixed('a redirect loop') : f.tooMany ? fixed('more than 10 hops') : ours`${fixed(f.hops.length)} hops, ends ${f.status || f.error}`}`);
  }
  // 4. Links the site advertises to agents must not end at a sign-in page.
  const adv = [...new Set(advertised.map((l) => { try { return new URL(l, base).href; } catch { return null; } }).filter((u) => u && new URL(u).origin === new URL(base).origin))].slice(0, 6);
  if (adv.length) {
    const res = await Promise.all(adv.map((u) => followRedirects(http, u)));
    const walled = res.filter((f) => f.hops.some((h) => LOGIN_PATH.test(new URL(h.to).pathname)) || f.status === 401 || f.status === 403);
    const loops = res.filter((f) => f.loop || f.tooMany);
    parts.push(1 - (walled.length + loops.length) / adv.length);
    c.evidence.push(ours`${fixed(adv.length)} advertised links (llms.txt, sitemap): ${fixed(walled.length)} end at a sign-in wall, ${fixed(loops.length)} loop`);
    for (const f of [...walled, ...loops].slice(0, 3)) c.evidence.push(ours`  ${chainText(f)}${f.status === 401 || f.status === 403 ? ours` (${f.status})` : ''}`);
  }
  c.score = mean(parts);
  c.status = statusOf(c.score);
  if (c.score < 1) c.fix = ours('Send every old or variant address to its page in one permanent redirect (301/308): http to https, one trailing-slash spelling, no loops; keep pages listed in llms.txt or the sitemap public, or drop them from those lists.');
  return c;
}

// ---- REST/API hygiene ----

const RATE_HEADER = /^(ratelimit|ratelimit-policy|ratelimit-limit|ratelimit-remaining|ratelimit-reset|x-ratelimit-[a-z-]+|x-rate-limit-[a-z-]+|retry-after)$/i;
const PAGE_HEADER = /^(link|x-total-count|x-total|x-pagination-[a-z-]+|x-page|x-per-page|x-next-page|content-range)$/i;
const PAGE_KEY = /^(next|next_?cursor|cursor|next_?page|page|pages|total|total_?count|total_?pages|has_?more|has_?next|next_?page_?token|offset|limit|per_?page|page_?size|links|meta|pagination)$/i;
const PAGE_PARAM = /^(limit|offset|page|per_?page|page_?size|cursor|after|before|starting_after|ending_before|page_?token|next_?token|skip|take|top)$/i;
const ERROR_KEY = /^(error|errors|message|detail|title|code|status|type)$/i;

const methodsOf = ['get', 'post', 'put', 'patch', 'delete'];
function specOps(spec) {
  const ops = [];
  const ref = (o) => {
    if (!o?.$ref || typeof o.$ref !== 'string' || !o.$ref.startsWith('#/')) return o;
    return o.$ref.slice(2).split('/').reduce((a, k) => a?.[k.replace(/~1/g, '/').replace(/~0/g, '~')], spec) ?? o;
  };
  for (const [path, item] of Object.entries(spec?.paths ?? {})) for (const m of methodsOf) {
    const op = item?.[m];
    if (!op) continue;
    const params = [...(item.parameters ?? []), ...(op.parameters ?? [])].map(ref).filter(Boolean);
    ops.push({ path, method: m.toUpperCase(), params, op });
  }
  return ops;
}
function specBase(spec, specUrl, base) {
  const s = spec?.servers?.[0]?.url ?? (spec?.basePath ? spec.basePath : '');
  try { return new URL(s || '/', specUrl ?? base).href.replace(/\/$/, ''); } catch { return new URL(base).origin; }
}

// calls: [{ method, url }] the app was seen making (same origin). spec: the
// parsed OpenAPI document, if the openapi check found one as JSON.
export async function apiHygieneCheck(base, http, { calls = [], spec = null, specUrl = null } = {}) {
  const c = check('api-hygiene', 'interfaces', ours('The app\'s API is agent-friendly: rate-limit headers, structured errors, pagination, idempotency'), 3, ['api-rate-limit-headers', 'api-error-model', 'api-pagination', 'api-idempotency']);
  const origin = new URL(base).origin;
  const seen = [...new Set(calls.filter((x) => (x.method ?? 'GET').toUpperCase() === 'GET').map((x) => { try { const u = new URL(x.url, base); return u.origin === origin && !STATIC_FILE.test(u.pathname) ? u.href : null; } catch { return null; } }).filter(Boolean))];
  const ops = spec ? specOps(spec) : [];
  const sBase = spec ? specBase(spec, specUrl, base) : null;
  const fromSpec = ops.filter((o) => o.method === 'GET' && !o.path.includes('{')).map((o) => sBase + o.path).filter((u) => { try { return new URL(u).origin === origin; } catch { return false; } });
  const probe = [...new Set([...seen.slice(0, 5), ...fromSpec.slice(0, 5)])].slice(0, 6);
  if (!probe.length && !ops.length) { c.status = 'na'; c.score = null; c.evidence.push(ours('no API call seen and no OpenAPI document: not scored')); return c; }
  if (seen.length) c.evidence.push(ours`the app was seen calling ${fixed(seen.length)} API addresses on its own origin${seen.length ? ours`, e.g. ${new URL(seen[0]).pathname}` : ''}`);
  if (spec) c.evidence.push(ours`OpenAPI document${specUrl ? ours` (${specUrl})` : ''}: ${fixed(ops.length)} operations`);
  // A surely missing address beside the first API address: how does the API say "not found"?
  const first = new URL(probe[0] ?? `${sBase}/`);
  const missing = new URL(`${first.pathname.replace(/[^/]*$/, '')}wrkr-no-such-resource-${Date.now().toString(36)}`, origin).href;
  const res = await Promise.all([...probe, missing].map((u) => http(u, { headers: { accept: 'application/json' } })));
  const missingR = res.at(-1);
  const parts = [];
  // 1. Rate-limit headers (seen on any answer, or documented in the spec).
  const rateSeen = res.flatMap((r) => Object.keys(r.headers ?? {}).filter((h) => RATE_HEADER.test(h)));
  const rateDoc = spec && /"(ratelimit[a-z-]*|x-rate-?limit-[a-z-]+|retry-after)"/i.test(JSON.stringify(spec));
  parts.push(rateSeen.length || rateDoc ? 1 : 0);
  c.evidence.push(ours`rate-limit headers: ${rateSeen.length ? [...new Set(rateSeen)].join(', ') : fixed('none on the answers')}${rateDoc ? fixed('; documented in the OpenAPI document') : ''}`);
  // 2. The error model: errors as problem+json, or JSON that shares its keys.
  // (An address that did not answer at all says nothing about the error model.)
  const errs = res.filter((r) => r.status && (r.status >= 400 || r === missingR));
  for (const r of res.filter((x) => !x.status)) c.evidence.push(ours`no answer: ${new URL(r.url).pathname} (${r.error})`);
  if (!errs.length) {
    if (!spec) { c.status = 'na'; c.score = null; c.evidence.push(ours('the API did not answer: not scored')); return c; }
  }
  const one = (r) => {
    const ct = r.headers?.['content-type'] ?? '';
    if (/application\/problem\+json/i.test(ct)) return { score: 1, keys: ['type', 'title', 'status'], how: 'problem+json' };
    const j = parse(r.text);
    if (r.status < 400) return { score: 0, keys: [], how: ours`${r.status} ${isHtml(r) ? fixed('with an HTML page') : fixed('not an error')} for an address that does not exist` };
    if (j && typeof j === 'object' && !Array.isArray(j)) { const keys = Object.keys(j).filter((k) => ERROR_KEY.test(k)); return { score: keys.length ? 1 : 0.5, keys, how: ours`JSON {${Object.keys(j).slice(0, 5).join(', ')}}` }; }
    return { score: 0, keys: [], how: isHtml(r) ? ours('an HTML page') : ours`${short(ct || ours('no content type'), 40)}` };
  };
  const judged = errs.map((r) => ({ r, ...one(r) }));
  let errScore = judged.length ? mean(judged.map((x) => x.score)) : 1;
  const jsonErrs = judged.filter((x) => x.keys.length);
  if (jsonErrs.length > 1 && !jsonErrs[0].keys.some((k) => jsonErrs.every((x) => x.keys.includes(k)))) { errScore *= 0.75; c.evidence.push(ours('error bodies do not share their keys: agents cannot read them one way')); }
  if (judged.length) parts.push(errScore);
  for (const x of judged.slice(0, 4)) c.evidence.push(ours`error: ${new URL(x.r.url).pathname} -> ${x.r.status || x.r.error}, ${x.how}`);
  // 3. Pagination: lists carry paging signals (live), or list operations take paging parameters (spec).
  const lists = res.filter((r) => ok(r) && r !== missingR).map((r) => ({ r, j: parse(r.text) })).filter(({ j }) => Array.isArray(j) || (j && typeof j === 'object' && Object.values(j).some(Array.isArray)));
  const specLists = ops.filter((o) => o.method === 'GET' && !/\}\/?$/.test(o.path));
  if (lists.length) {
    const paged = lists.filter(({ r, j }) => Object.keys(r.headers).some((h) => PAGE_HEADER.test(h) && (h !== 'link' || /rel="?next/i.test(r.headers.link))) || (!Array.isArray(j) && Object.keys(j).some((k) => PAGE_KEY.test(k))));
    parts.push(paged.length / lists.length);
    c.evidence.push(ours`pagination: ${fixed(paged.length)}/${fixed(lists.length)} list answers carry paging signals (Link rel=next, X-Total-Count, next/cursor/total keys)`);
  } else if (specLists.length) {
    const paged = specLists.filter((o) => o.params.some((p) => p?.in === 'query' && PAGE_PARAM.test(p.name ?? '')));
    parts.push(paged.length / specLists.length);
    c.evidence.push(ours`pagination: ${fixed(paged.length)}/${fixed(specLists.length)} documented list operations take paging parameters (limit, offset, page, cursor)`);
  } else c.evidence.push(ours('pagination: no list answer seen (calls without a session are refused) and none documented: not scored'));
  // 4. Idempotency keys, where the API documents writes.
  const writes = ops.filter((o) => o.method === 'POST' || o.method === 'PATCH');
  if (writes.length) {
    const keyed = writes.filter((o) => o.params.some((p) => p?.in === 'header' && /^idempotency-key$/i.test(p.name ?? '')));
    parts.push(keyed.length / writes.length);
    c.evidence.push(ours`idempotency: ${fixed(keyed.length)}/${fixed(writes.length)} documented POST/PATCH operations take an Idempotency-Key header`);
  } else c.evidence.push(ours('idempotency: no documented POST/PATCH operations: not scored'));
  c.score = mean(parts);
  c.status = statusOf(c.score);
  const fixes = [];
  if (!rateSeen.length && !rateDoc) fixes.push(ours('send RateLimit / RateLimit-Policy (or X-RateLimit-*) and Retry-After headers'));
  if (errScore < 1) fixes.push(ours('answer errors as application/problem+json (RFC 9457), and unknown API paths with a JSON 404, not the app\'s HTML page'));
  if (fixes.length || c.score < 1) c.fix = ours`Make the API readable for agents: ${fixes.length ? together(fixes, '; ') : fixed('page lists (Link rel=next or a cursor) and accept an Idempotency-Key header on POST')}.`;
  return c;
}

// ---- MCP: error model and auth ----

const MCP_HEADERS = { 'content-type': 'application/json', accept: 'application/json, text/event-stream', 'mcp-protocol-version': '2025-06-18' };
const rpcBody = (r) => {
  const t = /event-stream/.test(r.headers?.['content-type'] ?? '') ? r.text.split('\n').filter((l) => l.startsWith('data:')).map((l) => l.slice(5)).join('') : r.text;
  return parse(t);
};
const rpcError = (j) => j && typeof j === 'object' && j.error && Number.isInteger(j.error.code) && typeof j.error.message === 'string';
const bearerParam = (h, k) => (String(h ?? '').match(new RegExp(`${k}\\s*=\\s*"([^"]+)"`, 'i')) ?? [])[1] ?? null;

export async function mcpHygieneCheck(endpoint, http) {
  const c = check('mcp-hygiene', 'interfaces', ours('The MCP server answers bad calls with JSON-RPC errors and states its auth'), 2, ['mcp-error-model', 'mcp-auth', 'mcp-protected-resource-metadata']);
  if (!endpoint) { c.status = 'na'; c.score = null; c.evidence.push(ours('no MCP endpoint advertised: not scored')); return c; }
  const init = await http(endpoint, { method: 'POST', headers: MCP_HEADERS, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'wrkr-agent-readiness', version: '1' } } }) });
  const parts = [];
  if (init.status === 401 || init.status === 403) {
    // Auth: a 401 that names the protected-resource metadata (RFC 9728), which names an authorization server.
    const www = init.headers['www-authenticate'];
    let metaUrl = bearerParam(www, 'resource_metadata');
    c.evidence.push(ours`initialize without a token: ${init.status}; WWW-Authenticate ${www ? ours`"${short(www, 120)}"` : fixed('missing')}`);
    if (!metaUrl && www) metaUrl = new URL('/.well-known/oauth-protected-resource', endpoint).href;
    let meta = null;
    if (metaUrl) { const m = await http(new URL(metaUrl, endpoint).href); meta = ok(m) ? parse(m.text) : null; c.evidence.push(ours`protected-resource metadata ${metaUrl}: ${meta ? ours`authorization_servers ${JSON.stringify(meta.authorization_servers ?? [])}` : m.status || m.error}`); }
    parts.push(!www ? 0 : meta?.authorization_servers?.length ? 1 : 0.5);
    c.evidence.push(ours('error model: not reached without a token (not scored)'));
  } else if (!ok(init)) {
    c.status = 'fail'; c.score = 0; c.evidence.push(ours`initialize: ${init.status || init.error}: the advertised endpoint does not answer MCP`);
    c.fix = ours('Serve MCP (Streamable HTTP) at the endpoint the server card names.');
    return c;
  } else {
    c.evidence.push(ours('initialize without a token: accepted (an open server: auth not scored; fine for public, read-only tools)'));
    const sid = init.headers['mcp-session-id'];
    const h = sid ? { ...MCP_HEADERS, 'mcp-session-id': sid } : MCP_HEADERS;
    await http(endpoint, { method: 'POST', headers: h, body: JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) });
    const [badTool, badMethod, badJson] = await Promise.all([
      http(endpoint, { method: 'POST', headers: h, body: JSON.stringify({ jsonrpc: '2.0', id: 91, method: 'tools/call', params: { name: 'wrkr_no_such_tool', arguments: {} } }) }),
      http(endpoint, { method: 'POST', headers: h, body: JSON.stringify({ jsonrpc: '2.0', id: 92, method: 'wrkr/no_such_method', params: {} }) }),
      http(endpoint, { method: 'POST', headers: h, body: '{"jsonrpc": "2.0", "id": 93, "method": ' }),
    ]);
    const tj = rpcBody(badTool), mj = rpcBody(badMethod), jj = rpcBody(badJson);
    const s1 = rpcError(tj) || tj?.result?.isError === true ? 1 : 0;
    const s2 = rpcError(mj) ? (mj.error.code === -32601 ? 1 : 0.75) : 0;
    const s3 = rpcError(jj) ? 1 : badJson.status >= 400 && badJson.status < 500 ? 0.5 : 0;
    parts.push(mean([s1, s2, s3]));
    c.evidence.push(ours`unknown tool: ${badTool.status} ${rpcError(tj) ? ours`JSON-RPC error ${tj.error.code}` : tj?.result?.isError ? fixed('result with isError') : short(badTool.text || badTool.error || '', 60)}`);
    c.evidence.push(ours`unknown method: ${badMethod.status} ${rpcError(mj) ? ours`JSON-RPC error ${mj.error.code}${mj.error.code === -32601 ? '' : fixed(' (not -32601)')}` : short(badMethod.text || badMethod.error || '', 60)}`);
    c.evidence.push(ours`body that is not JSON: ${badJson.status} ${rpcError(jj) ? ours`JSON-RPC error ${jj.error.code}` : short(badJson.text || badJson.error || '', 60)}`);
  }
  c.score = mean(parts);
  c.status = statusOf(c.score);
  if (c.score < 1) c.fix = ours('Answer bad MCP calls with JSON-RPC errors (-32601 unknown method, -32602 unknown tool, -32700 parse error), and protect a private server with a 401 whose WWW-Authenticate names its protected-resource metadata (RFC 9728).');
  return c;
}

// ---- auth.md and pricing.md: reported, not scored ----

export async function agentDocsCheck(base, http, { llmsLinks = [] } = {}) {
  const c = check('agent-docs', 'discovery', ours('auth.md and pricing.md tell agents how to sign in and what it costs'), 0, ['auth-md', 'pricing-md']);
  const want = { 'auth.md': ['/auth.md', '/.well-known/auth.md'], 'pricing.md': ['/pricing.md', '/.well-known/pricing.md'] };
  for (const [name, paths] of Object.entries(want)) {
    const linked = llmsLinks.find((l) => new RegExp(`(^|/)${name.replace('.', '\\.')}$`, 'i').test(String(l).split(/[?#]/)[0]));
    const urls = [...new Set([...(linked ? [new URL(linked, base).href] : []), ...paths.map((p) => new URL(p, base).href)])];
    const res = await Promise.all(urls.map((u) => http(u, { headers: { accept: 'text/markdown, text/plain' } })));
    const hit = res.find((r) => ok(r) && !isHtml(r) && r.text.trim().length > 0);
    c.evidence.push(ours`${name}: ${hit ? ours`${new URL(hit.url).pathname} (${fixed(hit.text.length)} bytes)` : ours`not found (${together(res.map((r) => ours`${new URL(r.url).pathname} ${r.status || r.error}`), ', ')})`}`);
    c[name === 'auth.md' ? 'authMd' : 'pricingMd'] = !!hit;
  }
  c.status = 'info';
  return c;
}

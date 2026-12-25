// Interfaces an agent can use beside the screens: a GraphQL endpoint, the MCP
// server's discoverability (a SEP-2127 server card, an AI Catalog, a listing
// in the official MCP registry), and a developer portal with a machine-readable
// spec. Each check has the shape of the site checks (site.js).
//
// Requests: GETs, plus read-only GraphQL POSTs ({ __typename }, an
// introspection query, a query for a field that does not exist) to the
// site's own GraphQL candidates. The registry lookup is the only request off
// the site; it is optional (the caller passes the registry's address, or
// null) and a registry that does not answer leaves that part unscored.

import { ours, own as fixed, together } from '../secrets/index.js';

const ok = (r) => r.status >= 200 && r.status < 300;
const isHtml = (r) => /text\/html/i.test(r.headers?.['content-type'] ?? '') || /^\s*<(!doctype html|html)/i.test(r.text ?? '');
const parse = (t) => { try { return JSON.parse(t); } catch { return undefined; } };
const short = (s, n = 100) => (String(s).length > n ? ours`${String(s).slice(0, n)}…` : String(s));
const mean = (xs) => xs.reduce((a, b) => a + b, 0) / xs.length;
const statusOf = (score) => (score >= 0.999 ? 'pass' : score <= 0.001 ? 'fail' : 'partial');
const check = (id, layer, title, weight, ora) => ({ id, layer, title, weight, ora, evidence: [] });

// The registrable part of a host, roughly: the last two labels (three under
// a two-label public suffix such as co.uk).
const SUFFIX2 = /\.(co|com|org|net|gov|ac|edu)\.[a-z]{2}$/i;
export function siteDomain(host) {
  const h = String(host).toLowerCase().replace(/\.$/, '');
  if (/^[\d.]+$|^\[|:/.test(h) || !h.includes('.')) return h;
  const labels = h.split('.');
  return labels.slice(SUFFIX2.test(h) ? -3 : -2).join('.');
}
const sameSite = (a, b) => { try { return siteDomain(new URL(a).hostname) === siteDomain(new URL(b).hostname); } catch { return false; } };

const anchors = (html) => [...String(html ?? '').matchAll(/<a\b([^>]*)>([\s\S]*?)<\/a>/gi)].map((m) => {
  const href = m[1].match(/\bhref\s*=\s*("([^"]*)"|'([^']*)'|([^\s>]+))/i);
  return { href: href ? href[2] ?? href[3] ?? href[4] : null, text: m[2].replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim() };
}).filter((a) => a.href && !/^(#|mailto:|tel:|javascript:)/i.test(a.href));

// ---- GraphQL ----

export const GRAPHQL_PATHS = ['/graphql', '/api/graphql', '/graphql/v1', '/v1/graphql', '/query', '/gql'];
const GRAPHQL_URL = /\/(graphql|gql)(\/|\?|$)/i;
const SCHEMA_PATHS = ['/schema.graphql', '/graphql/schema.graphql', '/schema.gql', '/graphql.schema.json'];
const GQL_HEADERS = { 'content-type': 'application/json', accept: 'application/graphql-response+json, application/json' };
// What an answer must not carry: stack traces, internal paths, database errors.
const LEAK = [
  [/\bat [\w.$<>[\]]+ \([^()]*:\d+:\d+\)/, ours('a JavaScript stack trace')],
  [/Traceback \(most recent call last\)/, ours('a Python traceback')],
  [/"(stacktrace|stackTrace|exception)"\s*:/, ours('an exception object in extensions')],
  [/\bat [\w.$]+\([\w]+\.java:\d+\)/, ours('a Java stack trace')],
  [/SQLSTATE|syntax error at or near|ORA-\d{5}|SQLITE_ERROR|ER_[A-Z_]+:/, ours('a database error')],
  [/(\/home\/|\/usr\/src\/|\/var\/www\/|\/app\/node_modules\/|[A-Z]:\\\\(Users|inetpub|Program Files))/, ours('a server file path')],
];
const SECRET_FIELD = /^(password_?hash|hashed_?password|passwordDigest|password_digest|secret_?key|private_?key|api_?secret|client_?secret|salt)$/i;

const gqlBody = (r) => {
  const j = parse(r.text);
  return j && typeof j === 'object' && !Array.isArray(j) ? j : null;
};
const isGraphql = (r) => {
  const j = gqlBody(r);
  if (!j) return false;
  if (j.data && typeof j.data === 'object' && typeof j.data.__typename === 'string') return true;
  return Array.isArray(j.errors) && j.errors.some((e) => typeof e?.message === 'string') && Object.keys(j).every((k) => ['data', 'errors', 'extensions'].includes(k));
};
const post = (http, url, query) => http(url, { method: 'POST', headers: GQL_HEADERS, body: JSON.stringify({ query }) });

// seen: addresses the app was seen calling ({ method, url }); html: the
// homepage as served (a GraphQL address in its code counts as seen).
export async function graphqlCheck(base, http, { seen = [], html = '' } = {}) {
  const c = check('graphql', 'interfaces', ours('A GraphQL API states its schema, answers errors usefully and leaks nothing'), 2, ['graphql-introspection', 'graphql-schema', 'graphql-errors', 'graphql-auth-leak']);
  const inCode = [...String(html).matchAll(/["'`]((https?:\/\/[^"'`\s]+)?\/[^"'`\s]*(graphql|gql)[^"'`\s]*)["'`]/gi)].map((m) => m[1]);
  const fromApp = [...seen.map((x) => x.url), ...inCode].map((u) => { try { return new URL(u, base).href.split('#')[0]; } catch { return null; } })
    .filter((u) => u && GRAPHQL_URL.test(new URL(u).pathname) && sameSite(u, base));
  const cands = [...new Set([...fromApp.map((u) => u.split('?')[0]), ...GRAPHQL_PATHS.map((p) => new URL(p, base).href)])].slice(0, 8);
  const probes = await Promise.all(cands.map((u) => post(http, u, '{ __typename }')));
  const hit = probes.find(isGraphql) ?? probes.find((r, i) => (r.status === 401 || r.status === 403) && fromApp.some((u) => u.split('?')[0] === cands[i]));
  if (!hit) {
    c.status = 'na'; c.score = null;
    c.evidence.push(ours`no GraphQL endpoint: ${fromApp.length ? ours`${fixed(fromApp.length)} GraphQL-looking addresses seen in the app, ` : ''}${fixed(cands.length)} candidates probed (${GRAPHQL_PATHS.join(', ')}): not scored`);
    return c;
  }
  const endpoint = hit.url;
  c.endpoint = endpoint;
  const auth = hit.status === 401 || hit.status === 403;
  c.evidence.push(ours`endpoint ${endpoint}${fromApp.length ? fixed(' (seen in the app)') : fixed(' (found at a common path)')}: { __typename } -> ${hit.status}${auth ? fixed(', needs a token') : ''}`);
  const parts = [];
  const answers = [hit];
  // 1. The schema: introspection, else a published schema file.
  const intro = await post(http, endpoint, 'query IntrospectionQuery { __schema { queryType { name } mutationType { name } types { name kind fields { name } } } }');
  answers.push(intro);
  const ij = gqlBody(intro);
  const types = Array.isArray(ij?.data?.__schema?.types) ? ij.data.__schema.types : null;
  let published = null;
  if (!types) {
    const res = await Promise.all(SCHEMA_PATHS.map((p) => http(new URL(p, base).href, { headers: { accept: 'application/graphql, text/plain, application/json' } })));
    published = res.find((r) => ok(r) && !isHtml(r) && (/\b(type\s+Query\b|schema\s*\{)/.test(r.text) || /"__schema"/.test(r.text.slice(0, 2000)))) ?? null;
  }
  if (types) {
    const own = types.filter((t) => !String(t.name).startsWith('__'));
    c.evidence.push(ours`introspection: open, ${fixed(own.length)} types (query ${ij.data.__schema.queryType?.name ?? '?'}${ij.data.__schema.mutationType ? ours`, mutation ${ij.data.__schema.mutationType.name}` : ''})`);
    c.types = own.length;
    parts.push(1);
  } else if (published) {
    c.evidence.push(ours`introspection: ${intro.status} ${short(ij?.errors?.[0]?.message ?? intro.error ?? '', 60)}; schema published at ${new URL(published.url).pathname} (${fixed(published.text.length)} bytes)`);
    parts.push(1);
  } else if (auth || intro.status === 401 || intro.status === 403) {
    c.evidence.push(ours`introspection: ${intro.status} (needs a token) and no schema published at ${SCHEMA_PATHS.join(', ')}: not scored`);
  } else {
    c.evidence.push(ours`introspection: ${intro.status} ${short(ij?.errors?.[0]?.message ?? intro.error ?? '', 80)}; no schema published at ${SCHEMA_PATHS.join(', ')}`);
    parts.push(0);
  }
  // 2. Useful errors: a field that does not exist gets errors[].message, with locations or a code.
  const bad = await post(http, endpoint, '{ wrkrNoSuchField }');
  answers.push(bad);
  const bj = gqlBody(bad);
  const denied = bad.status === 401 || bad.status === 403;
  const e0 = !denied && Array.isArray(bj?.errors) ? bj.errors.find((e) => typeof e?.message === 'string' && e.message.trim()) : null;
  if (e0) {
    const located = Array.isArray(e0.locations) || typeof e0.extensions?.code === 'string';
    parts.push(located ? 1 : 0.75);
    c.evidence.push(ours`unknown field: ${bad.status}, "${short(e0.message, 80)}"${located ? ours`${e0.locations ? fixed(' with locations') : ''}${e0.extensions?.code ? ours` code ${e0.extensions.code}` : ''}` : fixed(' (no locations or code)')}`);
    if (!types && /did you mean/i.test(JSON.stringify(bj))) c.evidence.push(ours('field suggestions ("Did you mean …") reveal the schema although introspection is off'));
  } else if (denied) {
    const j = gqlBody(bad);
    parts.push(j && (j.errors || j.message || j.error) ? 1 : 0.5);
    c.evidence.push(ours`unknown field without a token: ${bad.status} ${j ? fixed('with a JSON error') : fixed('with no JSON error body')}`);
  } else {
    parts.push(0);
    c.evidence.push(ours`unknown field: ${bad.status || bad.error} ${isHtml(bad) ? fixed('an HTML page') : short(bad.text || '', 60)}: no GraphQL errors[] an agent can read`);
  }
  // 3. Nothing leaks: no stack traces, paths or database errors; no secret fields open to anyone.
  const leaks = answers.flatMap((r) => LEAK.filter(([re]) => re.test(r.text ?? '')).map(([, what]) => ours`${what} in the answer to ${r === hit ? fixed('{ __typename }') : r === intro ? fixed('introspection') : fixed('an unknown field')}`));
  const secret = types ? types.flatMap((t) => (t.fields ?? []).filter((f) => SECRET_FIELD.test(f.name)).map((f) => `${t.name}.${f.name}`)) : [];
  if (secret.length) leaks.push(ours`fields that look like secrets are open to introspection without a token: ${secret.slice(0, 4).join(', ')}`);
  parts.push(leaks.length ? 0 : 1);
  c.evidence.push(leaks.length ? ours`leaks: ${[...new Set(leaks)].join('; ')}` : ours('leaks: none (no stack traces, server paths, database errors or secret-looking fields)'));
  c.score = mean(parts);
  c.status = statusOf(c.score);
  if (c.score < 1) {
    const fixes = [];
    if (parts[0] === 0) fixes.push(ours('leave introspection on for the public schema, or publish the schema (SDL) at /schema.graphql'));
    if (!e0 && !denied) fixes.push(ours('answer bad queries with a GraphQL errors[] array (message, locations, extensions.code), not an HTML page'));
    if (leaks.length) fixes.push(ours('strip stack traces, file paths and database errors from error answers (production mode), and keep secret fields out of the public schema'));
    c.fix = ours`Make the GraphQL API usable for agents: ${together(fixes, '; ') || fixed('add locations or an extensions.code to errors')}.`;
  }
  return c;
}

// ---- MCP discoverability (SEP-2127 server cards, AI Catalog, the MCP registry) ----

export const MCP_REGISTRY = 'https://registry.modelcontextprotocol.io';
export const CARD_TYPE = 'application/mcp-server-card+json';
const REVERSE_DNS = /^[a-z0-9-]+(\.[a-z0-9-]+)+\/[\w.@-]+$/i;
const reverseOf = (domain) => String(domain).split('.').reverse().join('.');

// Is the server listed in the registry? Searches by the card's name and by
// the site's reversed domain (the registry's namespace for domain-verified
// names); a match is the same name, a name in that namespace, or a remote on
// the same site.
export async function registryLookup(http, registry, { name = null, domain = null, endpoint = null } = {}) {
  const terms = [...new Set([name, domain && reverseOf(domain)].filter((t) => t && t.trim().length >= 3))];
  const servers = [];
  let error = null;
  for (const t of terms) {
    const r = await http(`${registry.replace(/\/$/, '')}/v0.1/servers?search=${encodeURIComponent(t)}&version=latest&limit=50`, { headers: { accept: 'application/json' }, timeout: 5000 });
    const j = ok(r) ? parse(r.text) : null;
    if (!j || !Array.isArray(j.servers)) { error = ours`${r.status || r.error}`; continue; }
    servers.push(...j.servers.map((s) => s.server ?? s));
  }
  if (!servers.length && error) return { listed: null, error, terms };
  const ns = domain ? reverseOf(domain) : null;
  const match = servers.find((s) => (name && s.name === name)
    || (ns && (s.name?.startsWith(`${ns}/`) || s.name?.startsWith(`${ns}.`)))
    || (endpoint && (s.remotes ?? []).some((x) => { try { return new URL(x.url).host === new URL(endpoint).host; } catch { return false; } })));
  return { listed: !!match, name: match?.name ?? null, terms, seen: servers.length };
}

// endpoint/card/cardFrom: what the mcp check found (site.js). registry: the
// registry's address, or null to skip the lookup (offline, or a local site).
export async function mcpDiscoveryCheck(base, http, { endpoint = null, card = null, cardFrom = null, registry = null, domain = null } = {}) {
  const c = check('mcp-discovery', 'discovery', ours('The MCP server can be discovered: a server card where clients look, and a registry listing'), 1, ['mcp-server-card', 'ai-catalog', 'mcp-registry']);
  // 1. Where the card is: an AI Catalog entry or <endpoint>/server-card (SEP-2127), else a legacy spot.
  const catR = await http(new URL('/.well-known/ai-catalog.json', base).href, { headers: { accept: 'application/ai-catalog+json, application/json' } });
  const cat = ok(catR) ? parse(catR.text) : null;
  const entry = Array.isArray(cat?.entries) ? cat.entries.find((e) => e?.type === CARD_TYPE) : null;
  let std = null;
  if (entry?.data && typeof entry.data === 'object') std = { card: entry.data, from: ours('/.well-known/ai-catalog.json (embedded)') };
  else if (entry?.url) {
    const r = await http(new URL(entry.url, base).href, { headers: { accept: `${CARD_TYPE}, application/json` } });
    const j = ok(r) ? parse(r.text) : null;
    if (j && typeof j === 'object') std = { card: j, from: ours`/.well-known/ai-catalog.json -> ${entry.url}` };
    else c.evidence.push(ours`AI Catalog names a server card at ${entry.url}, which answers ${r.status || r.error}`);
  }
  const ep = endpoint ?? std?.card?.remotes?.[0]?.url ?? null;
  if (!std && ep) {
    const u = `${new URL(ep, base).href.replace(/\/$/, '')}/server-card`;
    const r = await http(u, { headers: { accept: `${CARD_TYPE}, application/json` } });
    const j = ok(r) ? parse(r.text) : null;
    if (j && typeof j === 'object' && !Array.isArray(j)) std = { card: j, from: new URL(u).pathname };
  }
  if (!std && !card && !ep) { c.status = 'na'; c.score = null; c.evidence.push(ours`no MCP server found (/.well-known/ai-catalog.json ${catR.status || catR.error}; the mcp check found no card): not scored`); return c; }
  c.evidence.push(ours`AI Catalog /.well-known/ai-catalog.json: ${cat ? ours`${fixed((cat.entries ?? []).length)} entries, ${entry ? fixed('one is an MCP server card') : fixed('none an MCP server card')}` : catR.status || catR.error}`);
  const parts = [];
  if (std) { parts.push(1); c.evidence.push(ours`server card at a SEP-2127 location: ${std.from}`); }
  else if (card) { parts.push(0.5); c.evidence.push(ours`server card only at ${cardFrom ?? fixed('a legacy address')}: SEP-2127 clients look in /.well-known/ai-catalog.json or at <endpoint>/server-card`); }
  else { parts.push(0); c.evidence.push(ours('no server card: the endpoint is known only from a <link rel="mcp">')); }
  // 2. The card says what SEP-2127 asks: a reverse-DNS name, version, description, remotes with type and url.
  const k = std?.card ?? card ?? {};
  const remotes = Array.isArray(k.remotes) ? k.remotes : [];
  const fields = { 'reverse-DNS name': REVERSE_DNS.test(k.name ?? ''), version: !!k.version, description: !!(k.description ?? k.serverInfo?.description), 'remotes (type, url)': remotes.some((x) => x?.type && x?.url) };
  parts.push(Object.values(fields).filter(Boolean).length / 4);
  c.evidence.push(ours`card fields: ${together(Object.entries(fields).map(([f, v]) => ours`${f} ${v ? fixed('yes') : fixed('no')}`), ', ')}${k.name ? ours` (name "${short(k.name, 60)}")` : ''}`);
  // 3. Listed in the official MCP registry (optional lookup off the site).
  if (!registry) c.evidence.push(ours('registry listing: not looked up (offline, a local site, or WRKR_MCP_REGISTRY=off): not scored'));
  else {
    const look = await registryLookup(http, registry, { name: REVERSE_DNS.test(k.name ?? '') ? k.name : null, domain: domain ?? siteDomain(new URL(base).hostname), endpoint: ep ? new URL(ep, base).href : null });
    if (look.listed === null) c.evidence.push(ours`registry ${registry}: no answer (${look.error}): not scored`);
    else {
      parts.push(look.listed ? 1 : 0);
      c.evidence.push(ours`registry ${registry}: ${look.listed ? ours`listed as ${look.name}` : ours`not listed (searched ${together(look.terms.map((t) => `"${t}"`), ', ')})`}`);
      c.registry = { listed: look.listed, name: look.name };
    }
  }
  c.score = mean(parts);
  c.status = statusOf(c.score);
  if (c.score < 1) {
    const fixes = [];
    if (parts[0] < 1) fixes.push(ours('publish a SEP-2127 server card at <endpoint>/server-card and list it in /.well-known/ai-catalog.json (type application/mcp-server-card+json)'));
    if (parts[1] < 1) fixes.push(ours('give the card a reverse-DNS name (com.example/app), version, description and remotes [{ type: "streamable-http", url }]'));
    if (c.registry && !c.registry.listed) fixes.push(ours('publish the server to the official MCP registry (mcp-publisher, with a domain-verified name)'));
    c.fix = ours`Make the MCP server discoverable: ${together(fixes, '; ')}.`;
  }
  return c;
}

// ---- developer portal ----

const DOCS_PATH = /^\/(docs?|developers?|developer-portal|dev|apis?|api-docs|api-reference|reference|documentation|openapi|swagger|graphiql|playground)(\/|$|\.)/i;
const DOCS_HOST = /^(docs|developers?|dev|api|apidocs|reference)\./i;
const DOCS_TEXT = /^(api|apis|developers?|developer (portal|docs|hub)|docs|documentation|api (docs|reference|documentation))$/i;
const DOCS_PAGE = /\b(api|apis|developers?|docs|documentation|reference|graphql|endpoints?|sdks?)\b/i;
const DOCS_UI = /swagger-ui|redoc|rapi-doc|rapidoc|stoplight|elements-api|graphiql|@scalar\/api-reference|api-reference/i;
const PORTAL_PATHS = ['/developers', '/developer', '/docs', '/api'];
const SPEC_HREF = /((openapi|swagger)[\w.-]*\.(json|ya?ml)|\/(openapi|swagger|api-docs)(\.json|\.ya?ml)?|schema\.graphql)(\?|#|$)/i;
const SPEC_TEXT = /^\s*(\{[\s\S]{0,200}"(openapi|swagger)"\s*:|(openapi|swagger)\s*:\s*['"]?\d)/i;

// home: the homepage answer. api: was an API seen (REST calls, an OpenAPI
// document, a GraphQL endpoint)? spec: { url } of a machine-readable spec the
// other checks found (OpenAPI, GraphQL schema or introspection), or null.
export async function devPortalCheck(base, http, { home = null, apiSeen = false, spec = null } = {}) {
  const c = check('dev-portal', 'discovery', ours('A developer portal is linked from the site and offers a machine-readable spec'), 1, ['developer-portal', 'api-docs-linked', 'openapi-linked']);
  const homeText = home && ok(home) ? home.text : '';
  const linked = anchors(homeText).map((a) => { try { return { ...a, url: new URL(a.href, base).href }; } catch { return null; } }).filter(Boolean)
    .filter((a) => { const u = new URL(a.url); return (sameSite(a.url, base) && (DOCS_PATH.test(u.pathname) || DOCS_HOST.test(u.hostname))) || DOCS_TEXT.test(a.text); });
  const linkedUrls = [...new Set(linked.map((a) => a.url.split('#')[0]))].slice(0, 3);
  const probeUrls = PORTAL_PATHS.map((p) => new URL(p, base).href).filter((u) => !linkedUrls.includes(u));
  const [lres, pres] = await Promise.all([Promise.all(linkedUrls.map((u) => http(u, { headers: { accept: 'text/html, text/markdown' } }))), linkedUrls.length ? [] : Promise.all(probeUrls.map((u) => http(u, { headers: { accept: 'text/html, text/markdown' } })))]);
  const fallback = (r) => homeText && r.text.trim() === homeText.trim();
  const portalLike = (r) => ok(r) && !fallback(r) && (DOCS_UI.test(r.text) || (isHtml(r) ? DOCS_PAGE.test(`${r.text.match(/<title[^>]*>([\s\S]*?)<\/title>/i)?.[1] ?? ''} ${r.text.match(/<h1[^>]*>([\s\S]*?)<\/h1>/i)?.[1] ?? ''}`) : /text\/(markdown|plain)/i.test(r.headers?.['content-type'] ?? '') && r.text.trim().length > 200));
  const viaLink = lres.find(portalLike);
  const viaProbe = viaLink ? null : pres.find(portalLike);
  const portal = viaLink ?? viaProbe ?? null;
  for (const r of lres) c.evidence.push(ours`linked from the homepage: ${r.url} -> ${r.status || r.error}${portalLike(r) ? fixed(', a developer page') : fallback(r) ? fixed(' (the app\'s fallback page)') : ''}`);
  if (!linkedUrls.length) c.evidence.push(ours`no link to docs, developers or API pages on the homepage; probed ${probeUrls.map((u) => new URL(u).pathname).join(', ')}: ${viaProbe ? ours`found ${new URL(viaProbe.url).pathname}` : fixed('nothing')}`);
  if (!portal && !apiSeen && !spec) { c.status = 'na'; c.score = null; c.evidence.push(ours('no API seen and no developer page: not scored')); return c; }
  const parts = [portal ? (viaLink ? 1 : 0.5) : 0];
  // The spec: one the other checks found, or one the portal page links.
  let specAt = spec?.url ?? null;
  if (!specAt && portal) {
    const hrefs = [...portal.text.matchAll(/(?:href|src|spec-url|url)\s*[=:]\s*["']([^"']+)["']/gi)].map((m) => m[1]).filter((h) => SPEC_HREF.test(h)).slice(0, 3);
    const res = await Promise.all(hrefs.map((h) => { try { return http(new URL(h, portal.url).href); } catch { return { status: 0, text: '' }; } }));
    const s = res.find((r) => ok(r) && (SPEC_TEXT.test(r.text.slice(0, 4000)) || /\btype\s+Query\b/.test(r.text)));
    if (s) specAt = s.url;
  }
  parts.push(specAt ? 1 : 0);
  c.evidence.push(ours`machine-readable spec: ${specAt ?? fixed('none found (OpenAPI, GraphQL schema, or one the portal links)')}`);
  c.portal = portal ? portal.url : null;
  c.score = mean(parts);
  c.status = statusOf(c.score);
  if (c.score < 1) {
    const fixes = [];
    if (!viaLink) fixes.push(portal ? ours`link ${new URL(portal.url).pathname} from the homepage (header or footer: "Developers" or "API")` : ours('publish a developer page (/developers or /docs/api) and link it from the homepage'));
    if (!specAt) fixes.push(ours('offer the OpenAPI document (or the GraphQL schema) there as a file agents can fetch'));
    c.fix = ours`Give agents a way in to the API: ${together(fixes, '; ')}.`;
  }
  return c;
}

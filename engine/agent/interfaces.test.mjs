// Agent readiness, the interfaces beside the screens (engine/agent/interfaces.js):
// GraphQL hygiene, MCP discoverability (SEP-2127 cards, AI Catalog, a mocked
// MCP registry), a developer portal; and the ARD draft (ard.js).
// Pure HTTP on local node servers: no browser, no internet.
//   node --test engine/agent/interfaces.test.mjs
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { makeHttp, siteChecks, registryFor } from './site.js';
import { graphqlCheck, mcpDiscoveryCheck, devPortalCheck, registryLookup, siteDomain, MCP_REGISTRY } from './interfaces.js';
import { ardOf } from './ard.js';
import { scoreAll } from './score.js';
import { nextFixes } from './run.js';

const here = dirname(fileURLToPath(import.meta.url));
const fixture = (f) => readFileSync(join(here, 'fixtures/interfaces', f), 'utf8');
const http = makeHttp();
const servers = [];
after(() => { for (const s of servers) s.close(); });

function serve(routes) {
  const server = createServer((req, res) => {
    let body = '';
    req.on('data', (d) => { body += d; });
    req.on('end', () => {
      const u = new URL(req.url, 'http://x');
      const h = routes[`${req.method} ${u.pathname}`] ?? routes[u.pathname] ?? routes['*'];
      if (h) return h(req, res, body, u);
      res.writeHead(404, { 'content-type': 'text/html' }); res.end('<html><body>Not found</body></html>');
    });
  });
  servers.push(server);
  return new Promise((r) => server.listen(0, '127.0.0.1', () => r(`http://127.0.0.1:${server.address().port}`)));
}
const send = (status, type, text, headers = {}) => (req, res) => { res.writeHead(status, { 'content-type': type, ...headers }); res.end(text); };
const json = (status, v, headers = {}) => send(status, 'application/json', JSON.stringify(v), headers);
const page = (t, body = '') => send(200, 'text/html', `<html><head><title>${t}</title></head><body><main><h1>${t}</h1>${body}</main></body></html>`);

// ---- GraphQL ----

const TYPES = [{ name: 'Query', kind: 'OBJECT', fields: [{ name: 'products' }] }, { name: 'Product', kind: 'OBJECT', fields: [{ name: 'id' }, { name: 'name' }] }, { name: '__Schema', kind: 'OBJECT', fields: [] }];
const goodGql = (req, res, body) => {
  const q = JSON.parse(body).query;
  if (/__schema/.test(q)) return json(200, { data: { __schema: { queryType: { name: 'Query' }, mutationType: null, types: TYPES } } })(req, res);
  if (/wrkrNoSuchField/.test(q)) return json(400, { errors: [{ message: 'Cannot query field "wrkrNoSuchField" on type "Query".', locations: [{ line: 1, column: 3 }], extensions: { code: 'GRAPHQL_VALIDATION_FAILED' } }] })(req, res);
  return json(200, { data: { __typename: 'Query' } })(req, res);
};

test('graphql: an endpoint at a common path with introspection, located errors and no leaks passes', async () => {
  const base = await serve({ 'POST /graphql': goodGql, '/': page('Shop') });
  const c = await graphqlCheck(base, http);
  assert.equal(c.weight, 2);
  assert.equal(c.status, 'pass', c.evidence.join('\n'));
  assert.equal(c.types, 2);
  const ev = c.evidence.join('\n');
  assert.match(ev, /endpoint .*\/graphql \(found at a common path\)/);
  assert.match(ev, /introspection: open, 2 types/);
  assert.match(ev, /unknown field: 400, .* with locations code GRAPHQL_VALIDATION_FAILED/);
  assert.match(ev, /leaks: none/);
});

test('graphql: an endpoint seen in the app with introspection off, no schema, a stack trace and secret-looking suggestions is found out', async () => {
  const leaky = (req, res, body) => {
    const q = JSON.parse(body).query;
    if (/__schema/.test(q)) return json(400, { errors: [{ message: 'GraphQL introspection is not allowed by Apollo Server' }] })(req, res);
    if (/wrkrNoSuchField/.test(q)) return json(500, { errors: [{ message: 'Cannot query field "wrkrNoSuchField" on type "Query". Did you mean "passwordHash"?', extensions: { exception: { stacktrace: ['GraphQLError: x', '    at validate (/app/node_modules/graphql/validation/validate.js:10:5)'] } } }] })(req, res);
    return json(200, { data: { __typename: 'Query' } })(req, res);
  };
  const base = await serve({ 'POST /api/gql': leaky, '/': page('Shop', '<script>fetch("/api/gql",{method:"POST"})</script>') });
  const c = await graphqlCheck(base, http, { seen: [{ method: 'POST', url: `${base}/api/gql` }] });
  const ev = c.evidence.join('\n');
  assert.equal(c.status, 'partial', ev);
  assert.match(ev, /\/api\/gql \(seen in the app\)/);
  assert.match(ev, /introspection: 400 GraphQL introspection is not allowed/);
  assert.match(ev, /field suggestions .* reveal the schema/);
  assert.match(ev, /leaks: .*JavaScript stack trace/);
  assert.match(ev, /an exception object in extensions/);
  // schema 0, errors 0.75 (a message, no locations or code), leaks 0
  assert.equal(Math.round(c.score * 100), 25);
  assert.match(c.fix, /publish the schema/);
  assert.match(c.fix, /strip stack traces/);
});

test('graphql: a private endpoint with a published schema and JSON 401s passes; found in page code', async () => {
  const deny = json(401, { errors: [{ message: 'Unauthorized', extensions: { code: 'UNAUTHENTICATED' } }] });
  const base = await serve({ 'POST /v2/graphql': deny, '/schema.graphql': send(200, 'application/graphql', fixture('schema.graphql')), '/': page('Shop') });
  const html = `<script>const API = "${base}/v2/graphql";</script>`;
  const c = await graphqlCheck(base, http, { html });
  const ev = c.evidence.join('\n');
  assert.equal(c.status, 'pass', ev);
  assert.match(ev, /\/v2\/graphql \(seen in the app\): \{ __typename \} -> 401, needs a token/);
  assert.match(ev, /schema published at \/schema\.graphql/);
  assert.match(ev, /unknown field without a token: 401 with a JSON error/);
});

test('graphql: no endpoint means not scored, never a penalty; an HTML fallback is not GraphQL', async () => {
  const base = await serve({ '*': page('App') });
  const c = await graphqlCheck(base, http, { html: '<a href="/graphql-tips">tips</a>' });
  assert.equal(c.status, 'na'); assert.equal(c.score, null);
  assert.match(c.evidence[0], /no GraphQL endpoint/);
  const r = scoreAll({ site: [{ id: 'x', weight: 4, status: 'pass', score: 1 }, c], states: [] });
  assert.equal(r.score, 100);
});

// ---- MCP discoverability ----

const registry = (servers) => (req, res, body, u) => {
  const s = (u.searchParams.get('search') ?? '').toLowerCase();
  json(200, { servers: servers.filter((x) => x.name.toLowerCase().includes(s)).map((server) => ({ server, _meta: { 'io.modelcontextprotocol.registry/official': { status: 'active', isLatest: true } } })), metadata: { count: 0 } })(req, res);
};

test('mcp-discovery: a SEP-2127 card in the AI Catalog, listed in the registry (mocked), passes', async () => {
  const reg = await serve({ 'GET /v0.1/servers': registry([{ name: 'com.shop/orders', description: 'Orders', version: '1.2.0', remotes: [{ type: 'streamable-http', url: 'https://mcp.shop.com/mcp' }] }]) });
  const card = { name: 'com.shop/orders', version: '1.2.0', description: 'Find and change orders.', remotes: [{ type: 'streamable-http', url: '/mcp' }] };
  const base = await serve({ '/.well-known/ai-catalog.json': json(200, { specVersion: '1.0', entries: [{ identifier: 'urn:air:shop.com:mcp:orders', type: 'application/mcp-server-card+json', url: '/mcp/server-card' }] }), '/mcp/server-card': json(200, card) });
  const c = await mcpDiscoveryCheck(base, http, { endpoint: '/mcp', registry: reg, domain: 'shop.com' });
  const ev = c.evidence.join('\n');
  assert.equal(c.weight, 1);
  assert.equal(c.status, 'pass', ev);
  assert.match(ev, /server card at a SEP-2127 location: \/\.well-known\/ai-catalog\.json -> \/mcp\/server-card/);
  assert.match(ev, /reverse-DNS name yes, version yes, description yes, remotes \(type, url\) yes/);
  assert.match(ev, /listed as com\.shop\/orders/);
});

test('mcp-discovery: a legacy card, not listed in the registry, is partial with fixes; a registry that does not answer is not scored', async () => {
  const reg = await serve({ 'GET /v0.1/servers': registry([{ name: 'io.github.someone/other', remotes: [] }]) });
  const base = await serve({});
  const legacy = { name: 'shop', description: 'Orders.', endpoint: '/mcp' };
  const c = await mcpDiscoveryCheck(base, http, { endpoint: '/mcp', card: legacy, cardFrom: '/.well-known/mcp.json', registry: reg, domain: 'shop.com' });
  const ev = c.evidence.join('\n');
  assert.equal(c.status, 'partial', ev);
  assert.match(ev, /server card only at \/\.well-known\/mcp\.json/);
  assert.match(ev, /not listed \(searched "com\.shop"\)/);
  // location 0.5, fields 1/4 (description only), registry 0
  assert.equal(Math.round(c.score * 100), 25);
  assert.match(c.fix, /ai-catalog\.json/); assert.match(c.fix, /reverse-DNS/); assert.match(c.fix, /MCP registry/);
  // The same, with the registry down: that part is left out, not failed.
  const dead = await serve({ '*': send(503, 'text/plain', 'down') });
  const d = await mcpDiscoveryCheck(base, http, { endpoint: '/mcp', card: legacy, cardFrom: '/.well-known/mcp.json', registry: dead, domain: 'shop.com' });
  assert.match(d.evidence.join('\n'), /no answer \(503\): not scored/);
  assert.equal(Math.round(d.score * 100), 38);
  // Offline (no registry given): not looked up.
  const o = await mcpDiscoveryCheck(base, http, { endpoint: '/mcp', card: legacy, registry: null });
  assert.match(o.evidence.join('\n'), /not looked up/);
});

test('mcp-discovery: no MCP server is not scored; the card at <endpoint>/server-card counts', async () => {
  const none = await mcpDiscoveryCheck(await serve({}), http, {});
  assert.equal(none.status, 'na');
  const base = await serve({ '/mcp/server-card': json(200, { name: 'com.shop/x', version: '1', description: 'x', remotes: [{ type: 'streamable-http', url: '/mcp' }] }) });
  const c = await mcpDiscoveryCheck(base, http, { endpoint: '/mcp' });
  assert.equal(c.status, 'pass', c.evidence.join('\n'));
  assert.match(c.evidence.join('\n'), /SEP-2127 location: \/mcp\/server-card/);
});

test('mcp registry: lookup by name, namespace or remote host; the registry address comes from the environment, never for local sites', async () => {
  const reg = await serve({ 'GET /v0.1/servers': registry([{ name: 'com.shop.api/orders', remotes: [] }, { name: 'io.github.x/shop', remotes: [{ url: 'https://mcp.shop.com/mcp' }] }]) });
  assert.equal((await registryLookup(http, reg, { domain: 'shop.com' })).name, 'com.shop.api/orders');
  assert.equal((await registryLookup(http, reg, { name: 'io.github.x/shop', endpoint: 'https://mcp.shop.com/mcp' })).listed, true);
  assert.equal((await registryLookup(http, reg, { domain: 'other.org' })).listed, false);
  assert.equal(siteDomain('api.shop.co.uk'), 'shop.co.uk'); assert.equal(siteDomain('www.shop.com'), 'shop.com');
  assert.equal(registryFor('http://127.0.0.1:3000', {}), null);
  assert.equal(registryFor('https://shop.test', {}), null);
  assert.equal(registryFor('https://shop.com', {}), MCP_REGISTRY);
  assert.equal(registryFor('https://shop.com', { WRKR_MCP_REGISTRY: 'off' }), null);
  assert.equal(registryFor('https://shop.com', { WRKR_MCP_REGISTRY: 'http://reg.local' }), 'http://reg.local');
});

// ---- developer portal ----

const SPEC = JSON.stringify({ openapi: '3.1.0', info: { title: 'Shop', version: '1' }, paths: {} });

test('dev-portal: a "Developers" link to a page that links an OpenAPI document passes', async () => {
  const base = await serve({ '/': page('Shop', '<footer><a href="/developers">Developers</a></footer>'), '/developers': send(200, 'text/html', fixture('developers.html')), '/specs/openapi.json': send(200, 'application/json', SPEC) });
  const home = await http(`${base}/`);
  const c = await devPortalCheck(base, http, { home, apiSeen: true });
  const ev = c.evidence.join('\n');
  assert.equal(c.weight, 1);
  assert.equal(c.status, 'pass', ev);
  assert.match(ev, /linked from the homepage: .*\/developers -> 200, a developer page/);
  assert.match(ev, /machine-readable spec: .*\/specs\/openapi\.json/);
});

test('dev-portal: an SPA fallback is no portal; with an API seen it fails, with none it is not scored; a probed page counts half', async () => {
  const shell = '<html><head><title>App</title></head><body><div id="root"></div></body></html>';
  const spa = await serve({ '*': send(200, 'text/html', shell) });
  const home = await http(`${spa}/`);
  const f = await devPortalCheck(spa, http, { home, apiSeen: true });
  assert.equal(f.status, 'fail', f.evidence.join('\n'));
  assert.match(f.fix, /publish a developer page/);
  const na = await devPortalCheck(spa, http, { home, apiSeen: false });
  assert.equal(na.status, 'na');
  const probed = await serve({ '/': page('Shop'), '/docs': page('Shop API documentation') });
  const p = await devPortalCheck(probed, http, { home: await http(`${probed}/`), apiSeen: true });
  assert.match(p.evidence.join('\n'), /probed .*: found \/docs/);
  assert.equal(p.score, 0.25, p.evidence.join('\n'));
  assert.match(p.fix, /link \/docs from the homepage/);
  const withSpec = await devPortalCheck(probed, http, { home: await http(`${probed}/`), apiSeen: true, spec: { url: `${probed}/openapi.json` } });
  assert.equal(withSpec.score, 0.75);
});

// ---- the site part: still 40 points, with the new checks in it ----

test('site: graphql, mcp-discovery and dev-portal run inside siteChecks; an AI Catalog card satisfies the mcp check', async () => {
  const card = { name: 'com.shop/list', version: '1', description: 'Read and change the shopping list.', remotes: [{ type: 'streamable-http', url: '/mcp' }] };
  const base = await serve({
    '/': page('Shop', '<a href="/developers">API</a>'), '/developers': send(200, 'text/html', fixture('developers.html')), '/specs/openapi.json': send(200, 'application/json', SPEC),
    'POST /graphql': goodGql, '/.well-known/ai-catalog.json': json(200, { specVersion: '1.0', entries: [{ identifier: 'urn:air:shop:mcp:list', type: 'application/mcp-server-card+json', data: card }] }),
  });
  const { checks } = await siteChecks(base, { http });
  const by = Object.fromEntries(checks.map((c) => [c.id, c]));
  assert.equal(by.graphql.status, 'pass', by.graphql.evidence.join('\n'));
  assert.equal(by['dev-portal'].status, 'pass', by['dev-portal'].evidence.join('\n'));
  assert.match(by.mcp.evidence.join('\n'), /server card from the AI Catalog/);
  assert.equal(by['mcp-discovery'].status, 'pass', by['mcp-discovery'].evidence.join('\n'));
  assert.match(by['mcp-discovery'].evidence.join('\n'), /registry listing: not looked up/, 'a local site is never looked up');
});

// ---- the ARD draft ----

test('ard: what an agent can and cannot do, the fixes ranked, not-applicable checks listed', () => {
  const site = [
    { id: 'bot-wall', title: 'No bot wall', weight: 5, status: 'pass', score: 1, evidence: [] },
    { id: 'mcp', title: 'MCP', weight: 3, status: 'pass', score: 1, tools: ['add_item'], evidence: [] },
    { id: 'llms-txt', title: 'llms.txt', weight: 3, status: 'fail', score: 0, evidence: ['/llms.txt: HTTP 404'], fix: 'Publish /llms.txt.' },
    { id: 'graphql', title: 'GraphQL', weight: 2, status: 'na', score: null, evidence: ['no GraphQL endpoint: not scored'] },
    { id: 'agent-docs', title: 'auth.md', weight: 0, status: 'info', evidence: ['auth.md: not found'] },
  ];
  const states = [
    { key: '/', label: '/ · signed out', signedIn: false, score: 1, checks: [{ id: 'named', weight: 25, score: 1 }] },
    { key: '/orders', label: '/orders · signed in', signedIn: true, score: 0.5, checks: [{ id: 'named', weight: 25, score: 0.5, fix: 'Name every control.' }], tasks: [{ id: 't1', goal: 'find order', verdict: 'blocked', why: 'two "Open" links' }] },
  ];
  const total = scoreAll({ site, states });
  const r = { app: 'https://shop.com', generated: '2026-12-09T10:00:00Z', ...total, site, states: states.map((s) => ({ ...s, score: Math.round(s.score * 100) })), operability: [{ id: 'named', title: 'Every control has an accessible name', mean: 75, states: 2, failingIn: 1, failing: ['/orders'] }] };
  r.next = nextFixes(r);
  const { json, markdown } = ardOf(r);
  assert.equal(json.kind, 'ard-draft');
  assert.deepEqual(json.can.map((x) => x.check), ['bot-wall', 'mcp', 'states']);
  assert.deepEqual(json.can[1].tools, ['add_item']);
  assert.deepEqual(json.cannot.map((x) => x.check), ['llms-txt', 'states:named']);
  assert.equal(json.cannot[1].fix, 'Name every control.');
  assert.deepEqual(json.notApplicable.map((x) => x.check), ['graphql']);
  assert.equal(json.info[0].check, 'agent-docs');
  assert.equal(json.screens.signedIn, 1); assert.equal(json.screens.fullyOperable, 1);
  assert.deepEqual(json.fixes.map((x) => x.check), ['named', 'llms-txt'], 'by points: 15 on the states, about 11 on the site');
  assert.match(markdown, /^# Agent readiness: https:\/\/shop\.com\n/);
  assert.match(markdown, /## What an agent can do\n\n- Reach the site without a challenge or bot wall \(`bot-wall`\)/);
  assert.match(markdown, /- Call the site's MCP tools: add_item \(`mcp`\)/);
  assert.match(markdown, /## What an agent cannot do yet\n\n- Find the key pages through \/llms\.txt \(`llms-txt`, 0%, 0\/[\d.]+ points\)\n {2}- Fix: Publish \/llms\.txt\./);
  assert.match(markdown, /Find some controls by name \(they have none\) on 1 of 2 screens/);
  assert.match(markdown, /## Agent tasks\n\n- blocked: find order/);
  assert.match(markdown, /## Fixes, by points won back\n\n1\. \+15 `named` \(1 screens\): Name every control\.\n2\. \+[\d.]+ `llms-txt`/);
  assert.match(markdown, /## Not applicable\n\n- `graphql`: no GraphQL endpoint/);
});

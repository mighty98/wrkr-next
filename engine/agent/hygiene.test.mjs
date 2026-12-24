// Agent readiness, the checks past the front door (engine/agent/hygiene.js),
// file drafts (generate.js), and main's statemap output scored per state.
// Pure HTTP: local node servers, no browser, no internet.
//   node --test engine/agent/hygiene.test.mjs
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { makeHttp, siteChecks } from './site.js';
import { redirectCheck, apiHygieneCheck, mcpHygieneCheck, agentDocsCheck, followRedirects } from './hygiene.js';
import { draftFiles, formTools } from './generate.js';
import { agentReadiness, webmcpCheck } from './run.js';
import { renderText } from './report.js';

const http = makeHttp();
const servers = [];
after(() => { for (const s of servers) s.close(); });

// A server from a table of "METHOD /path" (or "/path") -> (req, res, body) handlers.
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
const go = (to, status = 301) => (req, res) => { res.writeHead(status, { location: to }); res.end(); };
const page = (t) => send(200, 'text/html', `<html><head><title>${t}</title></head><body><main><h1>${t}</h1></main></body></html>`);

// ---- redirects ----

test('redirects: a long chain, a trailing-slash loop and an advertised page behind sign-in are found', async () => {
  const base = await serve({
    '/': go('/a', 302), '/a': go('/b'), '/b': go('/c'), '/c': page('Home'),
    '/docs': go('/docs/'), '/docs/': go('/docs'),
    '/guide': go('/login?next=/guide', 302), '/login': page('Sign in'),
    '/pricing': page('Pricing'), '/pricing/': go('/pricing'),
  });
  const c = await redirectCheck(base, http, { startPath: '/', paths: [`${base}/pricing`, `${base}/docs`], advertised: ['/guide', '/pricing'] });
  assert.equal(c.weight, 2);
  assert.equal(c.status, 'partial', c.evidence.join('\n'));
  const ev = c.evidence.join('\n');
  assert.match(ev, /start page: .*302 -> .*\/a 301 -> .*\/b 301 -> .*\/c/);
  assert.match(ev, /slash variant .*\/docs\/: a redirect loop/);
  assert.match(ev, /2 advertised links .*: 1 end at a sign-in wall, 0 loop/);
  // start: 3 hops = 0.5; slash: (1 + 0) / 2; advertised: 1/2. (No https part on http.)
  assert.equal(Math.round(c.score * 100), 50);
  assert.ok(c.fix);
  const loop = await followRedirects(http, `${base}/docs`);
  assert.equal(loop.loop, true);
});

test('redirects: a clean site passes', async () => {
  const base = await serve({ '/': page('Home'), '/about': page('About'), '/about/': go('/about', 308) });
  const c = await redirectCheck(base, http, { paths: [`${base}/about`], advertised: ['/about'] });
  assert.equal(c.status, 'pass', c.evidence.join('\n'));
  assert.equal(c.score, 1);
});

// ---- REST/API hygiene ----

const SPEC_GOOD = {
  openapi: '3.1.0', info: { title: 'Items', version: '1' }, servers: [{ url: '/api' }],
  components: { parameters: { Key: { name: 'Idempotency-Key', in: 'header', schema: { type: 'string' } } } },
  paths: {
    '/items': {
      get: { parameters: [{ name: 'cursor', in: 'query' }, { name: 'limit', in: 'query' }], responses: { 200: { headers: { 'RateLimit': {} } } } },
      post: { parameters: [{ $ref: '#/components/parameters/Key' }], responses: { 201: {} } },
    },
    '/items/{id}': { get: { responses: { 200: {} } }, patch: { parameters: [{ $ref: '#/components/parameters/Key' }] } },
  },
};

test('api-hygiene: rate-limit headers, problem+json errors, pagination and idempotency keys pass', async () => {
  const rl = { ratelimit: 'limit=100, remaining=99, reset=30', 'ratelimit-policy': '100;w=60' };
  const problem = (req, res) => { res.writeHead(404, { 'content-type': 'application/problem+json', ...rl }); res.end(JSON.stringify({ type: 'about:blank', title: 'Not Found', status: 404 })); };
  const base = await serve({
    'GET /api/items': send(200, 'application/json', JSON.stringify({ data: [{ id: 1 }], next_cursor: 'abc' }), { ...rl, link: '</api/items?cursor=abc>; rel="next"' }),
    'GET /api/me': (req, res) => { res.writeHead(401, { 'content-type': 'application/problem+json', ...rl }); res.end(JSON.stringify({ type: 'about:blank', title: 'Unauthorized', status: 401 })); },
    '*': problem,
  });
  const c = await apiHygieneCheck(base, http, { calls: [{ method: 'GET', url: `${base}/api/items` }, { method: 'GET', url: `${base}/api/me` }, { method: 'POST', url: `${base}/api/items` }], spec: SPEC_GOOD, specUrl: `${base}/openapi.json` });
  assert.equal(c.status, 'pass', c.evidence.join('\n'));
  const ev = c.evidence.join('\n');
  assert.match(ev, /rate-limit headers: ratelimit, ratelimit-policy/);
  assert.match(ev, /pagination: 1\/1 list answers carry paging signals/);
  assert.match(ev, /idempotency: 2\/2 documented POST\/PATCH operations take an Idempotency-Key header/);
});

test('api-hygiene: an HTML fallback for unknown API paths, bare lists and no idempotency are found out', async () => {
  const base = await serve({
    'GET /api/items': send(200, 'application/json', '[{"id":1},{"id":2}]'),
    'GET /api/me': send(401, 'text/plain', 'Unauthorized'),
    '*': send(200, 'text/html', '<!doctype html><html><body><div id="root"></div></body></html>'),
  });
  const spec = { openapi: '3.0.0', paths: { '/api/items': { post: {} } } };
  const c = await apiHygieneCheck(base, http, { calls: [{ method: 'GET', url: `${base}/api/items` }, { method: 'GET', url: `${base}/api/me` }], spec });
  assert.equal(c.status, 'fail', c.evidence.join('\n'));
  const ev = c.evidence.join('\n');
  assert.match(ev, /wrkr-no-such-resource-\w+ -> 200, 200 with an HTML page/);
  assert.match(ev, /pagination: 0\/1/);
  assert.match(ev, /idempotency: 0\/1/);
  assert.match(c.fix, /problem\+json/);
});

test('api-hygiene: consistent JSON errors count; with no API and no spec it does not apply', async () => {
  const base = await serve({ '*': send(404, 'application/json', '{"error":"not_found","message":"No such thing"}') });
  const c = await apiHygieneCheck(base, http, { calls: [{ method: 'GET', url: `${base}/api/v1/user` }] });
  assert.match(c.evidence.join('\n'), /JSON \{error, message\}/);
  assert.equal(c.status, 'partial', 'JSON errors pass; no rate-limit headers');
  const na = await apiHygieneCheck(base, http, { calls: [] });
  assert.equal(na.status, 'na');
  const statics = await apiHygieneCheck(base, http, { calls: [{ method: 'GET', url: `${base}/app.js` }, { method: 'GET', url: 'http://elsewhere.test/api/x' }] });
  assert.equal(statics.status, 'na', 'static files and other origins are not the app\'s API');
});

// ---- MCP: errors and auth ----

const mcpServer = (mode) => (req, res, body) => {
  if (mode === 'auth') { res.writeHead(401, { 'www-authenticate': `Bearer resource_metadata="http://${req.headers.host}/.well-known/oauth-protected-resource"`, 'content-type': 'application/json' }); return res.end('{"error":"invalid_token"}'); }
  if (mode === 'auth-bare') { res.writeHead(401); return res.end(); }
  let m;
  try { m = JSON.parse(body); } catch {
    if (mode === 'sloppy') { res.writeHead(500, { 'content-type': 'text/plain' }); return res.end('boom'); }
    res.writeHead(400, { 'content-type': 'application/json' }); return res.end(JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } }));
  }
  if (!m.id) { res.writeHead(202); return res.end(); }
  const reply = (o) => { res.writeHead(200, { 'content-type': 'application/json', 'mcp-session-id': 's1' }); res.end(JSON.stringify({ jsonrpc: '2.0', id: m.id, ...o })); };
  if (m.method === 'initialize') return reply({ result: { protocolVersion: '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 't', version: '1' } } });
  if (m.method === 'tools/list') return reply({ result: { tools: [{ name: 'add_item', description: 'Add an item to the shared shopping list.', inputSchema: { type: 'object' } }] } });
  if (mode === 'sloppy') return reply({ result: { content: [] } });
  if (m.method === 'tools/call') return reply({ error: { code: -32602, message: `Unknown tool: ${m.params?.name}` } });
  return reply({ error: { code: -32601, message: 'Method not found' } });
};

test('mcp-hygiene: JSON-RPC errors for bad calls pass; a server that answers everything with a result fails', async () => {
  const base = await serve({ 'POST /mcp': mcpServer('good'), 'POST /sloppy': mcpServer('sloppy') });
  const good = await mcpHygieneCheck(`${base}/mcp`, http);
  assert.equal(good.status, 'pass', good.evidence.join('\n'));
  assert.match(good.evidence.join('\n'), /unknown method: 200 JSON-RPC error -32601/);
  assert.match(good.evidence.join('\n'), /body that is not JSON: 400 JSON-RPC error -32700/);
  assert.match(good.evidence.join('\n'), /open server: auth not scored/);
  const bad = await mcpHygieneCheck(`${base}/sloppy`, http);
  assert.equal(bad.status, 'fail', bad.evidence.join('\n'));
  assert.ok(bad.fix);
  assert.equal((await mcpHygieneCheck(null, http)).status, 'na');
});

test('mcp-hygiene: a 401 naming protected-resource metadata passes; a bare 401 fails; the mcp check does not hold the token against the tools', async () => {
  const base = await serve({
    'POST /mcp': mcpServer('auth'), 'POST /bare': mcpServer('auth-bare'),
    '/.well-known/oauth-protected-resource': (req, res) => { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ resource: `http://${req.headers.host}/mcp`, authorization_servers: [`http://${req.headers.host}`] })); },
    '/.well-known/mcp.json': send(200, 'application/json', JSON.stringify({ name: 'items', description: 'Items for agents.', endpoint: '/mcp' })),
    '/': page('Items'),
  });
  const c = await mcpHygieneCheck(`${base}/mcp`, http);
  assert.equal(c.status, 'pass', c.evidence.join('\n'));
  assert.match(c.evidence.join('\n'), /authorization_servers \["http:\/\/127\.0\.0\.1/);
  const bare = await mcpHygieneCheck(`${base}/bare`, http);
  assert.equal(bare.status, 'fail');
  const site = Object.fromEntries((await siteChecks(base, { http })).checks.map((x) => [x.id, x]));
  assert.equal(site.mcp.status, 'pass', site.mcp.evidence.join('\n'));
  assert.equal(site['mcp-hygiene'].status, 'pass');
});

// ---- auth.md / pricing.md ----

test('agent-docs: auth.md found (also through llms.txt), pricing.md missing; reported, never scored', async () => {
  const base = await serve({ '/docs/auth.md': send(200, 'text/markdown', '# Auth\nUse OAuth.'), '*': send(200, 'text/html', '<html>app</html>') });
  const c = await agentDocsCheck(base, http, { llmsLinks: ['/docs/auth.md'] });
  assert.equal(c.status, 'info'); assert.equal(c.weight, 0);
  assert.equal(c.authMd, true); assert.equal(c.pricingMd, false, 'the HTML fallback is not pricing.md');
  assert.match(c.evidence.join('\n'), /auth\.md: \/docs\/auth\.md/);
});

// ---- the weights: the site part is 40 points ----

test('site weights add up to 40 when every check applies', async () => {
  const base = await serve({ '/': page('Home') });
  const { checks } = await siteChecks(base, { http });
  const total = [...checks, webmcpCheck([])].reduce((a, c) => a + c.weight, 0);
  assert.equal(total, 40);
  for (const id of ['redirects', 'api-hygiene', 'mcp-hygiene', 'agent-docs', 'graphql', 'mcp-discovery', 'dev-portal']) assert.ok(checks.some((c) => c.id === id), id);
  const w = Object.fromEntries([...checks, webmcpCheck([])].map((c) => [c.id, c.weight]));
  assert.deepEqual([w['bot-wall'], w['content-no-js'], w.mcp, w['structured-data'], w.graphql, w['mcp-discovery'], w['dev-portal']], [5, 5, 3, 1, 2, 1, 1], 'the 2026-12-09 re-balance');
});

// ---- generate-files ----

const ctl = (o) => ({ i: 0, role: 'button', name: 'Go', tag: 'button', type: null, native: true, context: '', field: false, label: null, ...o });

test('generate-files: llms.txt, a robots section and an MCP card from what was learned', () => {
  const facts = (title, controls = []) => ({ title, controls, structure: { main: 1, h1: 1, headings: 1, dialogs: [] }, pointerOnly: [], injection: [], webmcp: { tools: [], declarative: [] } });
  const result = { app: 'http://shop.test', site: [{ id: 'oauth', status: 'na' }, { id: 'agent-docs', authMd: true, pricingMd: false }] };
  Object.defineProperty(result, 'learned', { value: {
    app: 'http://shop.test/', title: 'Shop | Home', description: 'Buy things for the house.', sitemap: 'http://shop.test/sitemap.xml', sitemapLocs: ['http://shop.test/faq'], robots: null, llms: null, mcp: null,
    facts: [
      { url: 'http://shop.test/', signedIn: false, facts: facts('Shop') },
      { url: 'http://shop.test/orders', signedIn: true, facts: facts('Your orders', [
        ctl({ i: 1, role: 'textbox', tag: 'input', type: 'text', name: 'Order number', field: true, context: 'Find an order', label: { labelled: true } }),
        ctl({ i: 2, role: 'textbox', tag: 'input', type: 'password', name: 'Password', field: true, context: 'Find an order', label: { labelled: true } }),
        ctl({ i: 3, role: 'spinbutton', tag: 'input', type: 'number', name: 'Year', field: true, context: 'Find an order', label: { labelled: true } }),
        ctl({ i: 4, name: 'Find order', context: 'Find an order' }),
      ]) },
    ] } });
  const { files, notes } = draftFiles(result);
  assert.match(files['llms.txt'], /^# Shop\n\n> Buy things for the house\.\n/);
  assert.match(files['llms.txt'], /- \[Shop\]\(http:\/\/shop\.test\/\)/);
  assert.match(files['llms.txt'], /## After signing in[\s\S]*- \[Your orders\]\(http:\/\/shop\.test\/orders\)/);
  assert.match(files['llms.txt'], /\[auth\.md\]\(http:\/\/shop\.test\/auth\.md\)/);
  assert.match(files['robots-ai.txt'], /User-agent: Claude-User\n[\s\S]*Allow: \//);
  assert.match(files['robots-ai.txt'], /# User-agent: GPTBot/);
  assert.match(files['robots-ai.txt'], /Sitemap: http:\/\/shop\.test\/sitemap\.xml/);
  const card = JSON.parse(files['mcp.json']);
  assert.equal(card.name, 'shop');
  assert.equal(card.tools[0].name, 'find_order');
  assert.deepEqual(Object.keys(card.tools[0].inputSchema.properties), ['order_number', 'year'], 'password fields never become tool inputs');
  assert.equal(card.tools[0].inputSchema.properties.year.type, 'number');
  assert.ok(notes.some((n) => /placeholder endpoint/.test(n)));
  assert.equal(formTools([]).length, 0);
});

// ---- main's statemap output, scored per state ----

const stateFacts = (title, controls) => ({ url: '', title, lang: 'en', controls, pointerOnly: [], injection: [], structure: { main: 1, h1: 1, headings: 2, dialogs: [] }, webmcp: { tools: [], native: false, shim: true, declarative: [] }, api: { calls: 1, sameOrigin: 1, example: null, urls: [] }, password: false, textLength: 900 });

test('statemap (main\'s format): every state scored and said signed in or out; unrendered states listed with why; recorded API calls reach api-hygiene', async () => {
  const base = await serve({ '/api/v2/projects': send(401, 'application/json', '{"message":"missing token"}'), '*': page('Tasks') });
  const dir = mkdtempSync(join(tmpdir(), 'wrkr-sm-'));
  try {
    const st = (id, route, auth, at, extra) => ({ id, route, auth, at, screen: 'x', alerts: [], errors: [], signIn: false, phase: 'settled', recipe: { address: at, signedIn: auth, bodies: {} }, text: 'x', textLength: 1, ...extra });
    const good = [ctl({ i: 0, name: 'New project' }), ctl({ i: 1, role: 'link', tag: 'a', name: 'Projects' })];
    const sm = {
      app: `${base}/`, partial: true, formats: {}, learned: {},
      states: [
        st('000', '/projects', true, '/#/projects', { agent: stateFacts('Projects', good), recipe: { address: '/#/projects', signedIn: true, bodies: { 'GET /api/v2/projects': '[]', 'POST /api/v2/user/token/refresh': '{}' } } }),
        st('001', '/login', true, '/login', { auth: false, id: '001o', signIn: true, agent: { ...stateFacts('Sign in', [ctl({ i: 0, role: 'textbox', tag: 'input', field: true, name: '', label: { own: false, placeholder: true, placeholderOnly: true, labelled: false } }), ctl({ i: 1, name: 'Sign in' })]), password: true } }),
        st('002', '/settings', true, '/settings', { errors: ['stuck: the page did not answer in 60 s'] }),
        st('003', '/broken', true, '/broken', { agent: { error: 'Target page, context or browser has been closed' } }),
      ],
    };
    writeFileSync(join(dir, 'states.json'), JSON.stringify(sm));
    const r = await agentReadiness({ statemapFile: join(dir, 'states.json') });
    assert.equal(r.source, 'statemap'); assert.equal(r.partial, true);
    const by = Object.fromEntries(r.states.map((s) => [s.key.split(' #')[1], s]));
    assert.equal(by['000'].signedIn, true); assert.equal(by['000'].score, 100);
    assert.equal(by['001o'].signedIn, false); assert.ok(by['001o'].score < 100, 'the sign-in form\'s field has no label');
    assert.equal(by['002'].score, null); assert.match(by['002'].error, /not rendered: stuck/);
    assert.equal(by['003'].score, null); assert.match(by['003'].error, /closed/);
    const site = Object.fromEntries(r.site.map((c) => [c.id, c]));
    assert.equal(site.oauth.status, 'fail', 'a sign-in page was reached signed out');
    assert.match(site['api-hygiene'].evidence.join('\n'), /seen calling 1 API addresses/);
    assert.match(site['api-hygiene'].evidence.join('\n'), /\/api\/v2\/projects -> 401, JSON \{message\}/);
    const text = renderText(r);
    assert.match(text, /a statemap cut short/);
    assert.match(text, /States \(2 scored of 4: 1 signed in, 1 signed out/);
    assert.match(text, /signed in +\/projects · signed in/);
    assert.match(text, /signed out +\/login · signed out/);
    assert.match(text, /signed in +\/settings #002: not scored, not rendered: stuck/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

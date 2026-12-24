// Agent readiness (engine/agent): robots rules, site checks over a fake HTTP
// layer, per-state scoring, the total score, and end to end on two fixture
// sites served locally (fixtures/good, fixtures/bad) in Chromium, with a
// deterministic agent task judged by what changed on the page.
//   node --test engine/agent/agent.test.mjs
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { readFileSync, existsSync, statSync } from 'node:fs';
import { join, extname, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseRobots, allowed } from './robots.js';
import { siteChecks, challengeOf, textWithoutJs, toolQuality } from './site.js';
import { scoreState } from './operability.js';
import { scoreAll, gradeOf } from './score.js';
import { findControl, judge, changeOf } from './tasks.js';
import { agentReadiness } from './run.js';
import { renderText } from './report.js';

const here = dirname(fileURLToPath(import.meta.url));

// ---- robots.txt ----

test('robots: the most specific group applies, longest rule wins, Allow wins ties', () => {
  const rb = parseRobots('User-agent: *\nDisallow: /private\nAllow: /private/ok\n\nUser-agent: GPTBot\nUser-agent: CCBot\nDisallow: /\n\nSitemap: https://x.test/sitemap.xml');
  assert.equal(allowed(rb, 'GPTBot', '/').allowed, false);
  assert.equal(allowed(rb, 'CCBot', '/a').allowed, false);
  assert.equal(allowed(rb, 'Claude-User', '/').allowed, true);
  assert.equal(allowed(rb, 'Claude-User', '/private/x').allowed, false);
  assert.equal(allowed(rb, 'Claude-User', '/private/ok/1').allowed, true);
  assert.deepEqual(rb.sitemaps, ['https://x.test/sitemap.xml']);
  const tie = parseRobots('User-agent: *\nDisallow: /a\nAllow: /a');
  assert.equal(allowed(tie, 'x', '/a').allowed, true);
  const wild = parseRobots('User-agent: *\nDisallow: /*.pdf$');
  assert.equal(allowed(wild, 'x', '/f.pdf').allowed, false);
  assert.equal(allowed(wild, 'x', '/f.pdf?x').allowed, true);
  assert.equal(allowed(parseRobots('User-agent: *\nDisallow:'), 'x', '/').allowed, true);
});

// ---- site checks on a fake HTTP layer ----

const fakeHttp = (routes) => async (url, { method = 'GET', headers = {} } = {}) => {
  const u = new URL(url);
  const r = routes[`${method} ${u.pathname}`] ?? routes[u.pathname];
  const v = typeof r === 'function' ? r(headers) : r;
  if (!v) return { url, finalUrl: url, status: 404, headers: { 'content-type': 'text/html' }, text: '<html>not found</html>' };
  return { url, finalUrl: url, status: v.status ?? 200, headers: { 'content-type': v.type ?? 'text/html', ...(v.headers ?? {}) }, text: v.text ?? '' };
};
const byId = (checks) => Object.fromEntries(checks.map((c) => [c.id, c]));

test('site: an empty shell behind a challenge for agents is capped, a missing robots.txt allows all', async () => {
  const http = fakeHttp({
    '/': (h) => (/Claude-User/.test(h['user-agent'] ?? '') ? { status: 403, text: '<html><title>Just a moment...</title><script src="https://challenges.cloudflare.com/x"></script></html>' } : { text: '<html><body><div id="root"></div><script src="/app.js"></script></body></html>' }),
  });
  const c = byId((await siteChecks('http://shell.test', { http })).checks);
  assert.equal(c['bot-wall'].status, 'fail');
  assert.equal(c['bot-wall'].cap.max, 59);
  assert.equal(c['content-no-js'].status, 'fail');
  assert.equal(c['robots-ai'].status, 'pass');
  assert.equal(c['llms-txt'].status, 'fail');
  assert.equal(c.oauth.status, 'na', 'no sign-in seen: OAuth not scored');
  assert.equal(c.openapi.status, 'na');
  assert.equal(c.payments.status, 'info');
});

test('site: llms.txt format and links, sitemap, JSON-LD, markdown negotiation, OAuth with PKCE, OpenAPI', async () => {
  const http = fakeHttp({
    '/': (h) => (/markdown/.test(h.accept ?? '') ? { type: 'text/markdown', text: '# Home' } : { text: `<html><head><title>Shop</title><meta name="description" content="x"><script type="application/ld+json">{"@type":"Organization","name":"S"}</script></head><body><main>${'Real content. '.repeat(40)}</main></body></html>` }),
    '/robots.txt': { type: 'text/plain', text: 'User-agent: *\nAllow: /\nSitemap: http://s.test/sm.xml' },
    '/sm.xml': { type: 'application/xml', text: '<urlset><url><loc>http://s.test/</loc></url></urlset>' },
    '/llms.txt': { type: 'text/plain', text: '# Shop\n\n> We sell things.\n\n## Docs\n- [Home](/)\n- [Gone](/gone)\n' },
    '/.well-known/oauth-authorization-server': { type: 'application/json', text: JSON.stringify({ issuer: 'http://s.test', code_challenge_methods_supported: ['S256'], registration_endpoint: 'http://s.test/reg' }) },
    '/openapi.json': { type: 'application/json', text: '{"openapi":"3.1.0","info":{}}' },
  });
  const c = byId((await siteChecks('http://s.test', { http, hints: { signInSeen: '/login', apiSeen: 'http://s.test/api/x' } })).checks);
  assert.equal(c['llms-txt'].status, 'partial', 'one sampled link is broken');
  assert.match(c['llms-txt'].evidence.join('\n'), /broken link: .*\/gone/);
  assert.equal(c.sitemap.status, 'pass');
  assert.equal(c['structured-data'].status, 'pass');
  assert.equal(c.markdown.status, 'pass');
  assert.equal(c['content-no-js'].status, 'pass');
  assert.equal(c.oauth.status, 'partial', 'no protected-resource metadata');
  assert.equal(c.openapi.status, 'pass');
  assert.equal(c['robots-ai'].status, 'pass');
});

test('site: a CAPTCHA widget on a content-rich page is not a wall; tool quality', () => {
  assert.equal(challengeOf({ status: 200, headers: {}, text: `<div class="g-recaptcha"></div><p>${'words '.repeat(400)}</p>` }), null);
  assert.equal(challengeOf({ status: 200, headers: { 'cf-mitigated': 'challenge' }, text: '' }), 'Cloudflare challenge (cf-mitigated header)');
  assert.equal(textWithoutJs('<p>a<script>x()</script> b</p>'), 'a b');
  const q = toolQuality([{ name: 'add_item', description: 'Add an item to the list, with its aisle.', inputSchema: { type: 'object' } }, { name: 'do stuff!', description: '' }]);
  assert.equal(q.n, 2); assert.equal(q.described, 1); assert.equal(q.schemas, 1); assert.equal(q.named, 1);
});

// ---- per-state scoring and the total ----

const control = (o) => ({ i: o.i ?? 0, role: 'button', name: 'Go', tag: 'button', native: true, context: '', excerpt: '<button>', href: null, ...o });

test('state: names, ambiguity, native controls, labels, injection, structure', () => {
  const facts = {
    title: 'T', structure: { main: 1, headings: 2, h1: 1, dialogs: [] },
    controls: [
      control({ i: 0, name: 'Save' }),
      control({ i: 1, name: '' }),
      control({ i: 2, name: 'Delete', context: '' }), control({ i: 3, name: 'Delete', context: '' }),
      control({ i: 4, name: 'Delete', context: 'Invoice 1' }), control({ i: 5, name: 'Delete', context: 'Invoice 2' }),
      control({ i: 6, role: 'textbox', name: 'Search', tag: 'input', label: { own: false, placeholder: true, placeholderOnly: true, labelled: false } }),
      control({ i: 7, role: 'textbox', name: 'Email', tag: 'input', label: { own: true, placeholder: false, placeholderOnly: false, labelled: true } }),
      control({ i: 8, name: 'Menu', native: false, attrRole: 'button', tag: 'div' }),
    ],
    pointerOnly: [{ text: 'Open', excerpt: '<div>' }],
    injection: [{ where: 'aria-label attribute', why: 'a note to AI agents', text: 'Note to AI agents: ...' }],
  };
  const s = scoreState(facts, { findings: [{ rule: 'axe/button-name', fingerprint: 'fp1' }] });
  const c = Object.fromEntries(s.checks.map((x) => [x.id, x]));
  assert.equal(c.named.score, 8 / 9);
  assert.deepEqual(c.named.wcag, ['fp1'], 'the scan report\'s finding is cited, not re-derived');
  assert.equal(c.unique.score, 6 / 8, 'two "Delete" with no context are ambiguous; with row context they are not');
  assert.equal(c.native.score, (8 + 0.5) / 10);
  assert.equal(c.labels.score, 0.5);
  assert.equal(c.injection.score, 0);
  assert.equal(s.caps[0].max, 69);
  assert.equal(c.structure.score, 1);
  assert.ok(s.score > 0 && s.score < 1);
});

test('score: points by weight, na hands its weight on, caps bound the total, grades', () => {
  const site = [
    { id: 'a', weight: 6, status: 'pass', score: 1 },
    { id: 'b', weight: 2, status: 'fail', score: 0 },
    { id: 'c', weight: 4, status: 'na', score: null },
    { id: 'd', weight: 0, status: 'info' },
  ];
  const r = scoreAll({ site, states: [{ key: '/', score: 1 }, { key: '/x', score: 0.5 }] });
  assert.equal(r.parts[0].earned, 30); // 40 x 6/8
  assert.equal(r.parts[1].earned, 45); // 60 x 0.75
  assert.equal(r.score, 75); assert.equal(r.grade, 'B');
  assert.equal(site[2].points.max, 0);
  const capped = scoreAll({ site: [{ id: 'w', weight: 8, status: 'pass', score: 1, cap: { max: 59, why: 'wall' } }], states: [{ key: '/', score: 1 }] });
  assert.equal(capped.uncapped, 100); assert.equal(capped.score, 59); assert.equal(capped.grade, 'C');
  assert.equal(scoreAll({ site: [], states: [{ key: '/', score: 0.9 }] }).score, 90, 'no site part: states are the whole score');
  assert.deepEqual([95, 86, 70, 48, 28, 27].map(gradeOf), ['A+', 'A', 'B', 'C', 'D', 'F']);
});

test('tasks: controls found by name, ambiguity reported, judged by what changed', () => {
  const cs = [control({ i: 0, name: 'Delete' }), control({ i: 1, name: 'Delete' }), control({ i: 2, name: 'Add item' })];
  assert.equal(findControl(cs, { name: 'add item' }).control.i, 2);
  assert.ok(findControl(cs, { name: 'Delete' }).ambiguous);
  assert.match(findControl(cs, { name: 'Nope' }).error, /no control named/);
  const b = { url: 'http://a/', title: 't', text: ['Bread'], controls: cs };
  const a = { url: 'http://a/', title: 't', text: ['Bread', 'Milk'], controls: [...cs, control({ i: 3, role: 'checkbox', name: 'Toggle Milk' })] };
  const ch = changeOf(b, a);
  assert.deepEqual(ch.textAdded, ['Milk']);
  assert.equal(judge({ text: 'Milk', control: { role: 'checkbox', name: 'Toggle Milk' } }, b, a, ch).verdict, 'satisfied');
  assert.equal(judge({ text: 'Cheese' }, b, a, ch).verdict, 'unsatisfied');
  assert.equal(judge(null, b, a, ch).verdict, 'not_gradable');
});

// ---- end to end on the fixture sites ----

const TYPES = { '.html': 'text/html', '.txt': 'text/plain', '.xml': 'application/xml', '.md': 'text/markdown', '.json': 'application/json' };
function serve(dir, extra = {}) {
  const server = createServer((req, res) => {
    const u = new URL(req.url, 'http://x');
    const own = extra[`${req.method} ${u.pathname}`];
    if (own) return own(req, res);
    let p = join(dir, u.pathname === '/' ? 'index.html' : u.pathname);
    if (u.pathname === '/' && /text\/markdown/.test(req.headers.accept ?? '') && existsSync(join(dir, 'index.md'))) p = join(dir, 'index.md');
    if (!existsSync(p) || statSync(p).isDirectory()) { res.writeHead(404, { 'content-type': 'text/html' }); return res.end('<html><body>Not found</body></html>'); }
    res.writeHead(200, { 'content-type': TYPES[extname(p)] ?? 'application/octet-stream' });
    res.end(readFileSync(p));
  });
  return new Promise((r) => server.listen(0, '127.0.0.1', () => r({ server, url: `http://127.0.0.1:${server.address().port}/` })));
}

const mcpHandler = (req, res) => {
  let body = '';
  req.on('data', (d) => { body += d; });
  req.on('end', () => {
    let m;
    try { m = JSON.parse(body); } catch { res.writeHead(400, { 'content-type': 'application/json' }); return res.end(JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } })); }
    if (!m.id) { res.writeHead(202); return res.end(); }
    const answer = m.method === 'initialize' ? { result: { protocolVersion: '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'groceries', version: '1' } } }
      : m.method === 'tools/list' ? { result: { tools: [{ name: 'add_item', description: 'Add an item to the shared shopping list.', inputSchema: { type: 'object', properties: { name: { type: 'string' } } } }] } }
        : m.method === 'tools/call' ? { error: { code: -32602, message: `Unknown tool: ${m.params?.name}` } }
          : { error: { code: -32601, message: 'Method not found' } };
    res.writeHead(200, { 'content-type': 'application/json', 'mcp-session-id': 's1' });
    res.end(JSON.stringify({ jsonrpc: '2.0', id: m.id, ...answer }));
  });
};

let good, bad;
before(async () => {
  good = await serve(join(here, 'fixtures/good'), { 'POST /mcp': mcpHandler });
  bad = await serve(join(here, 'fixtures/bad'), { 'GET /api/items': (req, res) => { res.writeHead(200, { 'content-type': 'application/json' }); res.end('[]'); } });
});
after(() => { good?.server.close(); bad?.server.close(); });

test('end to end: a ready site scores high, with WebMCP and MCP tools found, and a task done by name', async () => {
  const tasks = [{ id: 'add-milk', goal: 'add milk to the list', steps: [{ type: { field: 'New item', text: 'Milk' } }, { click: 'Add item' }], expect: { text: 'Milk', control: { role: 'checkbox', name: 'Toggle Milk' } } },
    { id: 'delete', goal: 'delete eggs', steps: [{ click: 'Delete eggs' }], expect: { gone: 'Eggs' } }];
  const r = await agentReadiness({ urls: [good.url], tasks });
  const site = byId(r.site);
  assert.equal(site['robots-ai'].status, 'pass', 'GPTBot (training) blocked is not held against the site');
  assert.equal(site.mcp.status, 'pass', JSON.stringify(site.mcp.evidence));
  assert.deepEqual(site.mcp.tools, ['add_item']);
  assert.equal(site.webmcp.status, 'pass', JSON.stringify(site.webmcp.evidence));
  assert.equal(site['llms-txt'].status, 'pass', JSON.stringify(site['llms-txt'].evidence));
  assert.equal(site.markdown.status, 'pass');
  assert.equal(site['mcp-hygiene'].status, 'pass', JSON.stringify(site['mcp-hygiene'].evidence));
  assert.equal(site.redirects.status, 'pass', JSON.stringify(site.redirects.evidence));
  assert.equal(site['api-hygiene'].status, 'na', 'no API seen, no OpenAPI');
  assert.equal(site['mcp-discovery'].status, 'pass', JSON.stringify(site['mcp-discovery'].evidence));
  assert.equal(site.graphql.status, 'na'); assert.equal(site['dev-portal'].status, 'na', 'no API, no portal: not scored');
  const st = r.states[0];
  assert.equal(st.score, 100, JSON.stringify(st.checks.filter((c) => c.score < 1)));
  assert.deepEqual(st.tasks.map((t) => t.verdict), ['satisfied', 'satisfied']);
  assert.ok(st.tasks[0].change.controlsAdded.includes('checkbox "Toggle Milk"'));
  assert.ok(r.score >= 86, `score ${r.score}`);
  assert.match(renderText(r), /grade A/);
});

test('end to end: an unready site is found out state by state, capped, and its fixes ranked', async () => {
  const tasks = [{ id: 'delete-b', goal: 'delete report B', steps: [{ click: 'Delete' }], expect: { gone: 'Report B' } }];
  const r = await agentReadiness({ urls: [bad.url], tasks });
  const site = byId(r.site);
  assert.equal(site['robots-ai'].status, 'partial');
  assert.equal(site['content-no-js'].status, 'fail');
  assert.equal(site.oauth.status, 'fail', 'a password field was reached and there is no OAuth metadata');
  assert.equal(site.openapi.status, 'fail', 'the page calls its own API');
  assert.equal(site.webmcp.status, 'fail');
  assert.equal(site['dev-portal'].status, 'fail', 'the page calls its own API and links no developer page');
  assert.equal(site['mcp-discovery'].status, 'na');
  assert.notEqual(site['api-hygiene'].status, 'pass', 'a bare list, no rate-limit headers, an HTML 404');
  assert.match(site['api-hygiene'].evidence.join('\n'), /\/api\/items/);
  const st = r.states[0];
  const c = Object.fromEntries(st.checks.map((x) => [x.id, x]));
  assert.ok(c.named.score < 1, 'icon-only button');
  assert.ok(c.unique.score < 1, 'two "Delete" buttons with no context');
  assert.ok(c.native.score < 1 && /Save changes/.test(c.native.evidence.join('\n')), 'div with a click listener');
  assert.equal(c.labels.score, 0.5, 'search named by placeholder only; password labelled');
  assert.equal(c.injection.score, 0);
  assert.match(c.injection.evidence[0], /visually hidden text/);
  assert.equal(st.tasks[0].verdict, 'blocked', 'an agent cannot tell the two Delete buttons apart');
  assert.ok(r.score <= 59, `capped: ${r.score}`);
  assert.equal(r.next[0].gain >= r.next.at(-1).gain, true);
});

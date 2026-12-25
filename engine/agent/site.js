// Site checks for agent readiness: what an AI agent meets at the front door,
// from plain HTTP requests (no browser). Each check returns
//   { id, layer, title, weight, status, score, evidence: [..], fix, ora: [..] }
// status: pass | partial | fail | na (does not apply: left out of the score)
//       | info (reported, never scored).
// score: 0..1 for pass/partial/fail. `ora` names the Ora (ora.ai) checks this
// one covers, for engine/AGENT-READINESS.md.
//
// Requests: a bounded set (about 80), each with a time and size cap, all GET
// except the MCP handshake and error probes (hygiene.js) on an endpoint the site
// itself advertises, and read-only GraphQL queries (interfaces.js) to the site's
// own GraphQL candidates. One optional request leaves the site: the MCP registry
// lookup (registryFor). Nothing signs in, nothing is submitted.
import { resolveTxt } from 'node:dns/promises';
import { parseRobots, allowed } from './robots.js';
import { redirectCheck, apiHygieneCheck, mcpHygieneCheck, agentDocsCheck } from './hygiene.js';
import { graphqlCheck, mcpDiscoveryCheck, devPortalCheck, MCP_REGISTRY } from './interfaces.js';
import { ours, own as fixed } from '../secrets/index.js';

// The MCP registry to look a server up in: WRKR_MCP_REGISTRY (an address, or
// "off"), else the official one; never for a local site (it cannot be listed).
const LOCAL_HOST = /^(localhost|127\.\d+\.\d+\.\d+|\[::1\]|.+\.localhost|.+\.test)$/;
export function registryFor(base, env = process.env) {
  const set = env.WRKR_MCP_REGISTRY;
  if (set === 'off' || set === '0' || LOCAL_HOST.test(new URL(base).hostname)) return null;
  return set || MCP_REGISTRY;
}

export const UA = 'wrkr-agent-readiness/1 (+https://github.com/thewrkr/wrkr)';
const TIMEOUT_MS = 8000;
const MAX_BYTES = 2 * 1024 * 1024;

// Agents a site may choose to let in. "user": fetches a page because a person
// asked (an assistant browsing); "search": indexes for an AI answer engine;
// "training": collects training data (blocking these is a legitimate choice:
// reported, not scored).
export const AI_AGENTS = [
  { token: 'ChatGPT-User', kind: 'user' }, { token: 'Claude-User', kind: 'user' }, { token: 'Perplexity-User', kind: 'user' },
  { token: 'OAI-SearchBot', kind: 'search' }, { token: 'Claude-SearchBot', kind: 'search' }, { token: 'PerplexityBot', kind: 'search' },
  { token: 'GPTBot', kind: 'training' }, { token: 'ClaudeBot', kind: 'training' }, { token: 'Google-Extended', kind: 'training' },
  { token: 'Applebot-Extended', kind: 'training' }, { token: 'CCBot', kind: 'training' }, { token: 'Meta-ExternalAgent', kind: 'training' },
];

// Challenge pages and bot walls, by what they print or set.
const CHALLENGE = [
  [/cf-chl-|challenges\.cloudflare\.com|<title>\s*Just a moment/i, ours('Cloudflare challenge')],
  [/Attention Required! \| Cloudflare/i, ours('Cloudflare block page')],
  [/_Incapsula_Resource|Incapsula incident/i, 'Imperva/Incapsula'],
  [/captcha-delivery\.com|datadome/i, 'DataDome'],
  [/px-captcha|perimeterx/i, 'PerimeterX/HUMAN'],
  [/akamai.{0,40}(bot|reference #)|Access Denied.{0,200}Reference #/is, 'Akamai'],
  [/g-recaptcha|hcaptcha\.com|turnstile/i, ours('CAPTCHA on the page')],
  [/enable javascript and cookies to continue|verify(ing)? you are (a )?human/i, ours('human verification')],
];

export function makeHttp(fetchImpl = globalThis.fetch) {
  return async function http(url, { method = 'GET', headers = {}, body = null, timeout = TIMEOUT_MS, redirect = 'follow' } = {}) {
    const t0 = Date.now();
    try {
      const res = await fetchImpl(url, { method, headers: { 'user-agent': UA, ...headers }, body, redirect, signal: AbortSignal.timeout(timeout) });
      let text = '';
      if (res.body?.getReader) {
        const reader = res.body.getReader();
        const chunks = []; let n = 0;
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          chunks.push(value); n += value.length;
          if (n > MAX_BYTES) { await reader.cancel().catch(() => {}); break; }
        }
        text = new TextDecoder().decode(Buffer.concat(chunks.map((c) => Buffer.from(c))));
      } else text = await res.text();
      const h = {};
      res.headers.forEach((v, k) => { h[k.toLowerCase()] = v; });
      return { url, finalUrl: res.url || url, status: res.status, headers: h, text, ms: Date.now() - t0 };
    } catch (e) {
      return { url, finalUrl: url, status: 0, headers: {}, text: '', error: String(e.cause?.code ?? e.name ?? e.message), ms: Date.now() - t0 };
    }
  };
}

const ok = (r) => r.status >= 200 && r.status < 300;
const isHtml = (r) => /text\/html/i.test(r.headers['content-type'] ?? '') || /^\s*<(!doctype html|html)/i.test(r.text);
const json = (r) => { try { return ok(r) ? JSON.parse(r.text) : null; } catch { return null; } };
const said = (r) => (r.status ? ours`${r.status}${ok(r) && isHtml(r) ? fixed(' (an HTML page: the app fallback, not this file)') : ''}` : r.error);
const short = (s, n = 120) => (s.length > n ? ours`${s.slice(0, n)}…` : s);
const check = (id, layer, title, weight, ora, fields) => ({ id, layer, title, weight, ora, evidence: [], ...fields });

// Visible text of raw HTML, without running any script.
export function textWithoutJs(html) {
  return String(html)
    .replace(/<(script|style|noscript|template|svg)\b[\s\S]*?<\/\1>/gi, ' ')
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/g, ' ').replace(/&[a-z]+;|&#\d+;/gi, ' ')
    .replace(/\s+/g, ' ').trim();
}

export function jsonLdBlocks(html) {
  const out = [];
  for (const m of String(html).matchAll(/<script[^>]*type=["']?application\/ld\+json["']?[^>]*>([\s\S]*?)<\/script>/gi)) {
    try { out.push({ ok: true, value: JSON.parse(m[1].trim()) }); } catch (e) { out.push({ ok: false, error: e.message, excerpt: short(m[1].trim(), 80) }); }
  }
  return out;
}

const typesOf = (v, acc = new Set()) => {
  if (Array.isArray(v)) { for (const x of v) typesOf(x, acc); return acc; }
  if (v && typeof v === 'object') {
    const t = v['@type'];
    for (const x of Array.isArray(t) ? t : t ? [t] : []) acc.add(String(x));
    if (v['@graph']) typesOf(v['@graph'], acc);
    for (const [k, x] of Object.entries(v)) if (k !== '@graph' && x && typeof x === 'object') typesOf(x, acc);
  }
  return acc;
};

const linkTags = (html) => [...String(html).matchAll(/<link\b[^>]*>/gi)].map((m) => {
  const a = {};
  for (const x of m[0].matchAll(/([\w:-]+)\s*=\s*("([^"]*)"|'([^']*)'|([^\s>]+))/g)) a[x[1].toLowerCase()] = x[3] ?? x[4] ?? x[5];
  return a;
});

export function challengeOf(r) {
  if (r.headers['cf-mitigated'] === 'challenge') return ours('Cloudflare challenge (cf-mitigated header)');
  if (r.status === 429) return ours('rate limited (429)');
  for (const [re, name] of CHALLENGE) if (re.test(r.text.slice(0, 200000))) {
    // A CAPTCHA widget on a normal, content-rich page is a form, not a wall.
    if (name === 'CAPTCHA on the page' && textWithoutJs(r.text).length > 1500) continue;
    return name;
  }
  if ((r.status === 403 || r.status === 503) && textWithoutJs(r.text).length < 1500) return ours`HTTP ${r.status} with little content`;
  return null;
}

// ---- the checks ----

export async function siteChecks(origin, { http = makeHttp(), hints = {} } = {}) {
  const base = new URL(origin).origin;
  const at = (p) => new URL(p, base).href;
  // The homepage three ways: as wrkr (no JS), as a person-driven AI agent, as a browser.
  const BROWSER_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
  const AGENT_UA = `Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko; compatible; Claude-User/1.0; ${UA})`;
  const [home, homeAgent, homeBrowser, robotsR, llms, llmsFull, md] = await Promise.all([
    http(at(hints.path ?? '/'), { headers: { accept: 'text/html' } }),
    http(at(hints.path ?? '/'), { headers: { accept: 'text/html', 'user-agent': AGENT_UA } }),
    http(at(hints.path ?? '/'), { headers: { accept: 'text/html', 'user-agent': BROWSER_UA } }),
    http(at('/robots.txt')),
    http(at('/llms.txt')),
    http(at('/llms-full.txt')),
    http(at(hints.path ?? '/'), { headers: { accept: 'text/markdown, text/plain;q=0.5' } }),
  ]);
  const checks = [];
  // What the checks learn about the site, for the drafts of `wrkr agent --generate-files`.
  const learned = { llmsLinks: [], sitemapLocs: [], sitemap: null, robots: ok(robotsR) && !isHtml(robotsR) ? robotsR.text : null, llms: ok(llms) && !isHtml(llms) ? llms.text : null, title: null, description: null, mcp: null, spec: null };
  if (ok(home) && isHtml(home)) {
    learned.title = (home.text.match(/<title[^>]*>([\s\S]*?)<\/title>/i)?.[1] ?? '').replace(/\s+/g, ' ').trim() || null;
    learned.description = home.text.match(/<meta[^>]+name=["']description["'][^>]+content=["']([^"']+)/i)?.[1]?.trim() ?? null;
  }

  // 1. robots.txt for AI agents
  {
    const c = check('robots-ai', 'access', ours('robots.txt lets AI agents in'), 4, ['robots-ai-search', 'robots-ai-user', 'robots-policy']);
    const robotsText = ok(robotsR) && !isHtml(robotsR) ? robotsR.text : null;
    if (robotsText === null) {
      c.status = 'pass'; c.score = 1;
      c.evidence.push(robotsR.status === 404 ? ours('no robots.txt (404): every agent is allowed') : ours`robots.txt not readable (${robotsR.status || robotsR.error}): agents treat it as allow-all`);
    } else {
      const rb = parseRobots(robotsText);
      const rows = AI_AGENTS.map((a) => ({ ...a, ...allowed(rb, a.token, '/') }));
      const scored = rows.filter((r) => r.kind !== 'training');
      const blocked = scored.filter((r) => !r.allowed);
      c.score = (scored.length - blocked.length) / scored.length;
      c.status = c.score === 1 ? 'pass' : c.score === 0 ? 'fail' : 'partial';
      for (const r of rows) c.evidence.push(ours`${r.token} (${r.kind}): ${r.allowed ? fixed('allowed') : fixed('blocked')} on / ${r.rule ? ours`by "${r.rule}"` : ''}${r.group ? ours` [group ${r.group}]` : fixed(' [no group]')}`.trim());
      c.sitemaps = rb.sitemaps;
      if (blocked.length) c.fix = ours`Allow agents that act for a person or an answer engine: add "User-agent: ${blocked[0].token}" with "Allow: /" (training crawlers can stay blocked).`;
    }
    checks.push(c);
  }

  // 2. bot wall / challenge
  {
    const c = check('bot-wall', 'access', ours('No bot wall or challenge for AI agents'), 5, ['bot-detection', 'waf-block', 'agent-blocked']);
    const wa = challengeOf(homeAgent), wb = challengeOf(homeBrowser), wu = challengeOf(home);
    c.evidence.push(ours`as an AI agent (Claude-User): HTTP ${homeAgent.status || homeAgent.error}${wa ? ours`, ${wa}` : ''}`);
    c.evidence.push(ours`as a browser: HTTP ${homeBrowser.status || homeBrowser.error}${wb ? ours`, ${wb}` : ''}`);
    c.evidence.push(ours`as wrkr: HTTP ${home.status || home.error}${wu ? ours`, ${wu}` : ''}`);
    if (!homeAgent.status && !homeBrowser.status) { c.status = 'na'; c.evidence.push(ours('site did not answer')); }
    else if (wa) { c.status = 'fail'; c.score = 0; c.cap = { max: 59, why: ours`AI agents meet a wall: ${wa}` }; c.fix = wb ? ours('Every visitor without JavaScript meets a challenge: serve the page, challenge only abusive traffic.') : ours('The wall singles out AI agents: allow verified agent traffic (signed requests, Web Bot Auth) through the WAF.'); }
    else { c.status = 'pass'; c.score = 1; }
    checks.push(c);
  }

  // 3. content readable without JavaScript
  {
    const c = check('content-no-js', 'access', ours('Content is readable without running JavaScript'), 5, ['content-no-js', 'ssr', 'js-only']);
    if (!ok(home) || !isHtml(home)) { c.status = 'na'; c.evidence.push(ours`homepage: HTTP ${home.status || home.error}, ${home.headers['content-type'] ?? fixed('no content type')}`); }
    else {
      const raw = textWithoutJs(home.text);
      const rendered = hints.renderedText ?? null;
      const ratio = rendered ? Math.min(1, raw.length / Math.max(1, rendered)) : null;
      c.evidence.push(ours`${fixed(raw.length)} characters of text in the HTML as served${rendered ? ours`, ${rendered} once rendered (${fixed(Math.round(ratio * 100))}%)` : ''}`);
      c.evidence.push(ours`as served: "${short(raw, 140)}"`);
      const shell = raw.length < 200 || /enable javascript|requires javascript|you need to enable/i.test(raw) && raw.length < 600;
      if (shell) { c.status = 'fail'; c.score = 0; c.cap = { max: 59, why: ours('the page is an empty shell without JavaScript') }; c.fix = ours('Render the page on the server (SSR or prerender) so the HTML carries its content; agents that fetch do not run scripts.'); }
      else if (ratio !== null && ratio < 0.5) { c.status = 'partial'; c.score = ratio; c.fix = ours('Most of the content appears only after scripts run: render it on the server.'); }
      else { c.status = 'pass'; c.score = 1; }
      const mainAt = home.text.search(/<main\b/i);
      c.evidence.push(mainAt < 0 ? ours('no <main> in the HTML as served') : ours`<main> at ${fixed(Math.round((mainAt / home.text.length) * 100))}% of the document`);
    }
    checks.push(c);
  }

  // 4. llms.txt
  {
    const c = check('llms-txt', 'discovery', ours('llms.txt guides agents to the content'), 3, ['llms-txt-exists', 'llms-txt-format', 'llms-txt-links', 'llms-full-txt']);
    const text = ok(llms) && !isHtml(llms) ? llms.text : null;
    if (text === null) { c.status = 'fail'; c.score = 0; c.evidence.push(ours`/llms.txt: HTTP ${llms.status || llms.error}${ok(llms) ? fixed(' (an HTML page, not llms.txt)') : ''}`); c.fix = ours('Publish /llms.txt: a "# Name" title, a "> summary" line, and sections of markdown links to the pages agents need.'); }
    else {
      const h1 = /^#\s+\S/m.test(text.split(/\n/).find((l) => l.trim()) ?? '');
      const summary = /^>\s+\S/m.test(text);
      const links = learned.llmsLinks = [...text.matchAll(/\[([^\]]+)\]\(([^)\s]+)\)/g)].map((m) => m[2]);
      const sample = links.slice(0, 5).map((l) => { try { return new URL(l, base).href; } catch { return null; } }).filter(Boolean);
      const res = await Promise.all(sample.map((u) => http(u, { method: 'GET', headers: { accept: 'text/markdown, text/html' } })));
      const live = res.filter(ok).length;
      const parts = [h1, summary, links.length > 0, sample.length ? live === sample.length : false];
      c.score = parts.filter(Boolean).length / parts.length;
      c.status = c.score === 1 ? 'pass' : 'partial';
      c.evidence.push(ours`/llms.txt: ${fixed(text.length)} bytes; title line ${h1 ? fixed('yes') : fixed('no')}; summary ("> ") ${summary ? fixed('yes') : fixed('no')}; ${fixed(links.length)} links; ${live}/${fixed(sample.length)} sampled links answer 2xx`);
      for (const r of res.filter((r) => !ok(r))) c.evidence.push(ours`broken link: ${r.url} -> ${r.status || r.error}`);
      if (c.score < 1) c.fix = ours('Follow the llms.txt format: one "# Title", a "> summary", then "## Section" lists of [name](url) links that resolve.');
    }
    c.evidence.push(ours`/llms-full.txt: ${ok(llmsFull) && !isHtml(llmsFull) ? ours`${fixed(llmsFull.text.length)} bytes` : ours`HTTP ${said(llmsFull)}`}`);
    checks.push(c);
  }

  // 5. sitemap
  {
    const c = check('sitemap', 'discovery', ours('A sitemap lists the pages'), 2, ['sitemap-exists', 'sitemap-valid']);
    const listed = checks[0].sitemaps ?? [];
    const urls = [...new Set([...listed, at('/sitemap.xml')])].slice(0, 3);
    const res = await Promise.all(urls.map((u) => http(u)));
    const good = res.find((r) => ok(r) && /<(urlset|sitemapindex)\b/i.test(r.text));
    for (const r of res) c.evidence.push(ours`${r.url}: HTTP ${said(r)}${ok(r) && !isHtml(r) ? ours`, ${fixed((r.text.match(/<loc>/gi) ?? []).length)} <loc> entries` : ''}`);
    if (good) { learned.sitemap = good.url; learned.sitemapLocs = [...good.text.matchAll(/<loc>\s*([^<\s]+)\s*<\/loc>/gi)].map((m) => m[1]).slice(0, 50); }
    if (good) { c.status = 'pass'; c.score = 1; if (!listed.length) c.evidence.push(ours('robots.txt does not name it (Sitemap: line): agents may not find it')); }
    else { c.status = 'fail'; c.score = 0; c.fix = ours('Serve /sitemap.xml (urlset) and name it in robots.txt with a "Sitemap:" line.'); }
    checks.push(c);
  }

  // 6. structured data
  {
    const c = check('structured-data', 'discovery', ours('Structured data (JSON-LD) describes the site'), 1, ['jsonld-present', 'org-schema', 'metadata']);
    if (!ok(home) || !isHtml(home)) { c.status = 'na'; }
    else {
      const blocks = jsonLdBlocks(home.text);
      const types = new Set(blocks.filter((b) => b.ok).flatMap((b) => [...typesOf(b.value)]));
      const bad = blocks.filter((b) => !b.ok);
      const title = (home.text.match(/<title[^>]*>([\s\S]*?)<\/title>/i)?.[1] ?? '').trim();
      const desc = /<meta[^>]+name=["']description["'][^>]+content=["'][^"']+/i.test(home.text);
      const og = /<meta[^>]+property=["']og:(title|description)["']/i.test(home.text);
      c.evidence.push(ours`${fixed(blocks.length)} JSON-LD blocks${bad.length ? ours`, ${fixed(bad.length)} not valid JSON (${bad[0].error})` : ''}; types: ${[...types].join(', ') || fixed('none')}`);
      c.evidence.push(ours`<title> ${title ? ours`"${short(title, 60)}"` : fixed('missing')}; meta description ${desc ? fixed('yes') : fixed('no')}; Open Graph ${og ? fixed('yes') : fixed('no')}`);
      const parts = [blocks.some((b) => b.ok), !bad.length, [...types].some((t) => /Organization|WebSite|Product|SoftwareApplication|LocalBusiness|Person/.test(t)), !!title && desc];
      c.score = parts.filter(Boolean).length / parts.length;
      c.status = c.score === 1 ? 'pass' : c.score === 0 ? 'fail' : 'partial';
      if (c.score < 1) c.fix = ours('Add a JSON-LD <script type="application/ld+json"> with an Organization or WebSite (name, url, logo), plus <title> and a meta description.');
    }
    checks.push(c);
  }

  // 7. markdown alternates
  {
    const c = check('markdown', 'access', ours('Pages offer a markdown version'), 1, ['markdown-negotiation', 'markdown-alternate']);
    const ct = md.headers['content-type'] ?? '';
    const negotiated = ok(md) && /text\/markdown/i.test(ct);
    const alt = ok(home) ? linkTags(home.text).find((l) => /alternate/i.test(l.rel ?? '') && /markdown/i.test(l.type ?? '')) : null;
    let mdFile = null;
    if (!negotiated && !alt) { const r = await http(at(hints.path && hints.path !== '/' ? `${hints.path.replace(/\/$/, '')}.md` : '/index.md')); if (ok(r) && !isHtml(r)) mdFile = r.url; }
    c.evidence.push(ours`Accept: text/markdown -> ${md.status || md.error} ${ct || ''}`.trim());
    c.evidence.push(alt ? ours`<link rel="alternate" type="${alt.type}" href="${alt.href}">` : ours('no <link rel="alternate" type="text/markdown">'));
    if (mdFile) c.evidence.push(ours`${mdFile} serves markdown`);
    c.status = negotiated || alt || mdFile ? 'pass' : 'fail';
    c.score = c.status === 'pass' ? 1 : 0;
    if (c.status === 'fail') c.fix = ours('Answer "Accept: text/markdown" with a markdown rendering, or link one with <link rel="alternate" type="text/markdown" href="…">.');
    checks.push(c);
  }

  // 8. MCP discovery (+ the server's tools, if it advertises one)
  const mcp = await mcpCheck(base, at, http, home);
  checks.push(mcp);

  // 9. OAuth / OIDC metadata
  {
    const c = check('oauth', 'interfaces', ours('Agents can get delegated access (OAuth/OIDC metadata)'), 2, ['oauth-metadata', 'oidc-discovery', 'pkce', 'dynamic-client-registration', 'protected-resource-metadata']);
    const [as, oidc, prm] = await Promise.all(['/.well-known/oauth-authorization-server', '/.well-known/openid-configuration', '/.well-known/oauth-protected-resource'].map((p) => http(at(p))));
    const meta = json(as) ?? json(oidc);
    const pr = json(prm);
    c.evidence.push(ours`oauth-authorization-server ${json(as) ? fixed('JSON') : said(as)}, openid-configuration ${json(oidc) ? fixed('JSON') : said(oidc)}, oauth-protected-resource ${json(prm) ? fixed('JSON') : said(prm)}`);
    if (!meta && !pr) {
      // Only sites people sign in to need it: a sign-in form seen in a reached state says so.
      if (hints.signInSeen) { c.status = 'fail'; c.score = 0; c.evidence.push(ours`a sign-in form was reached (${hints.signInSeen}), but no OAuth metadata: an agent can only sign in by typing a password`); c.fix = ours('Publish RFC 8414 authorization-server metadata with PKCE (S256) so agents can get delegated, revocable access.'); }
      else { c.status = 'na'; c.evidence.push(ours('no sign-in form was reached: not scored')); }
    } else {
      const pkce = (meta?.code_challenge_methods_supported ?? []).includes('S256');
      const dcr = !!meta?.registration_endpoint;
      const parts = [!!meta?.issuer, pkce, dcr, !!pr];
      c.score = parts.filter(Boolean).length / parts.length;
      c.status = c.score === 1 ? 'pass' : 'partial';
      c.evidence.push(ours`issuer ${meta?.issuer ?? fixed('none')}; PKCE S256 ${pkce ? fixed('yes') : fixed('no')}; dynamic client registration ${dcr ? fixed('yes') : fixed('no')}; protected-resource metadata ${pr ? fixed('yes') : fixed('no')}`);
    }
    checks.push(c);
  }

  // 10. OpenAPI / API catalog
  {
    const c = check('openapi', 'interfaces', ours('The API is described (OpenAPI / API catalog)'), 2, ['openapi-spec', 'api-catalog']);
    const paths = ['/.well-known/api-catalog', '/openapi.json', '/openapi.yaml', '/swagger.json', '/api/openapi.json', '/api-docs', '/v3/api-docs'];
    const desc = ok(home) ? linkTags(home.text).find((l) => /service-desc/i.test(l.rel ?? '')) : null;
    if (desc?.href) paths.unshift(desc.href);
    const res = await Promise.all(paths.map((p) => http(at(p))));
    const spec = res.find((r) => ok(r) && /"?(openapi|swagger)"?\s*[:=]\s*"?\d|"linkset"|"api-catalog"/i.test(r.text.slice(0, 4000)));
    if (spec) { learned.specAt = spec.url; c.status = 'pass'; c.score = 1; c.evidence.push(ours`${spec.url}: ${short(spec.text.replace(/\s+/g, ' '), 100)}`); }
    else if (hints.apiSeen) { c.status = 'fail'; c.score = 0; c.evidence.push(ours`the app calls its own API (${hints.apiSeen}), but no description was found at ${paths.join(', ')}`); c.fix = ours('Publish an OpenAPI document and link it from /.well-known/api-catalog (RFC 9727) or <link rel="service-desc">.'); }
    else { c.status = 'na'; c.evidence.push(ours('no API calls seen and no description found: not scored')); }
    // (The document itself, for api-hygiene: an api-catalog's linkset is followed to its service-desc once.)
    if (spec) {
      let doc = json(spec), docUrl = spec.url;
      const sd = doc?.linkset?.flatMap((l) => l['service-desc'] ?? [])?.[0]?.href;
      if (sd) { const r = await http(new URL(sd, spec.url).href); doc = json(r); docUrl = r.url; }
      if (doc?.paths) { learned.spec = doc; learned.specUrl = docUrl; } else c.evidence.push(ours('the description is not JSON OpenAPI: API hygiene reads only live answers'));
    }
    checks.push(c);
  }

  // 10b. the API's hygiene (rate limits, errors, pagination, idempotency)
  checks.push(await apiHygieneCheck(base, http, { calls: hints.apiCalls ?? (hints.apiSeen ? [{ method: 'GET', url: hints.apiSeen }] : []), spec: learned.spec, specUrl: learned.specUrl }));

  // 10c. the MCP server's error model and auth
  checks.push(await mcpHygieneCheck(mcp.endpoint ? new URL(mcp.endpoint, base).href : null, http));

  // 10c'. the MCP server's discoverability: SEP-2127 card, AI Catalog, the official registry
  // (the registry lookup is the one request off the site: skipped for local sites and with WRKR_MCP_REGISTRY=off).
  const registry = hints.registry !== undefined ? hints.registry : registryFor(base);
  checks.push(await mcpDiscoveryCheck(base, http, { endpoint: mcp.endpoint ?? null, card: mcp.card?.card ?? null, cardFrom: mcp.card?.from ?? null, registry }));

  // 10c''. GraphQL (scored only when the site has an endpoint)
  const graphql = await graphqlCheck(base, http, { seen: hints.apiCalls ?? (hints.apiSeen ? [{ method: 'GET', url: hints.apiSeen }] : []), html: ok(home) ? home.text : '' });
  checks.push(graphql);

  // 10c'''. a developer portal with a machine-readable spec
  {
    const openapi = checks.find((x) => x.id === 'openapi');
    const specUrl = openapi?.status === 'pass' ? learned.specUrl ?? learned.specAt ?? null : null;
    const gqlSpec = graphql.endpoint && graphql.score !== null && /introspection: open|schema published/.test(graphql.evidence.join('\n')) ? graphql.endpoint : null;
    checks.push(await devPortalCheck(base, http, { home, apiSeen: !!(hints.apiSeen || graphql.endpoint), spec: specUrl || gqlSpec ? { url: specUrl ?? gqlSpec } : null }));
  }

  // 10d. redirects
  checks.push(await redirectCheck(base, http, { startPath: hints.path ?? '/', paths: hints.paths ?? [], advertised: [...learned.llmsLinks, ...learned.sitemapLocs] }));

  // 10e. auth.md and pricing.md: reported
  checks.push(await agentDocsCheck(base, http, { llmsLinks: learned.llmsLinks }));

  // 11. agent instructions and catalogs (AGENTS.md, A2A agent card): reported
  {
    const c = check('agent-files', 'discovery', ours('Agent instructions and catalogs (AGENTS.md, agent card)'), 0, ['agents-md', 'ard-catalog', 'ai-catalog', 'a2a-agent-card']);
    const files = ['/AGENTS.md', '/agents.md', '/.well-known/agent-card.json', '/.well-known/agent.json', '/.well-known/ai-plugin.json'];
    const res = await Promise.all(files.map((p) => http(at(p))));
    for (const r of res) c.evidence.push(ours`${new URL(r.url).pathname}: ${ok(r) && !isHtml(r) ? ours`present (${fixed(r.text.length)} bytes)` : r.status || r.error}`);
    c.status = 'info';
    checks.push(c);
  }

  // 12. payment protocols: informational
  {
    const c = check('payments', 'payments', ours('Agent payment protocols (x402, ACP, UCP)'), 0, ['x402', 'acp', 'ucp', 'mpp', 'agent-checkout']);
    const res = await Promise.all(['/.well-known/x402', '/.well-known/acp.json', '/.well-known/ucp', '/.well-known/mpp'].map((p) => http(at(p))));
    const x402 = res[0], acp = res[1], ucp = res[2], mpp = res[3];
    c.evidence.push(ours`x402: ${ok(x402) ? fixed('discovery document present') : x402.status === 402 ? fixed('answers 402 Payment Required') : x402.status || x402.error}`);
    c.evidence.push(ours`ACP: ${ok(acp) && json(acp) ? fixed('present') : acp.status || acp.error}; UCP: ${ok(ucp) && !isHtml(ucp) ? fixed('present') : ucp.status || ucp.error}; MPP: ${ok(mpp) && !isHtml(mpp) ? fixed('present') : mpp.status || mpp.error}`);
    c.status = 'info';
    checks.push(c);
  }

  // 13. emerging agent-discovery standards: reported (detection only, never scored)
  {
    const c = check('emerging-discovery', 'discovery', ours('Emerging agent-discovery standards (Link header, well-known search, Content Signals, Web Bot Auth, DNS-AID, agent-skills)'), 0,
      ['link-header', 'well-known-search', 'content-signals', 'web-bot-auth', 'dns-aid', 'agent-skills']);
    const [search, wba, skills] = await Promise.all([
      http(at('/.well-known/search')),
      http(at('/.well-known/http-message-signatures-directory')),
      http(at('/.well-known/agent-skills.json')),
    ]);
    // Link response header (RFC 8288): the HTTP-native way to advertise alternates, specs, authorization servers
    const linkHdr = home.headers['link'] ?? homeAgent.headers['link'] ?? homeBrowser.headers['link'] ?? null;
    if (linkHdr) {
      const rels = [...new Set([...linkHdr.matchAll(/rel\s*=\s*"?([^",;\s]+)"?/gi)].map((m) => m[1].toLowerCase()))];
      c.evidence.push(ours`Link header (RFC 8288): ${rels.join(', ') || fixed('present')}`);
    } else c.evidence.push(ours('Link header (RFC 8288): none on the homepage'));
    // search: OpenSearch <link rel="search"> or a /.well-known/search document
    const osLink = ok(home) ? linkTags(home.text).find((l) => /\bsearch\b/i.test(l.rel ?? '') && /opensearch/i.test(l.type ?? '')) : null;
    c.evidence.push(ours`search: ${osLink ? ours`OpenSearch <link rel="search" href="${osLink.href}">` : ok(search) && !isHtml(search) ? fixed('/.well-known/search present') : ours`none (/.well-known/search ${said(search)})`}`);
    // Content Signals: a Content-Signal line in robots.txt, or a content-usage / content-signal response header
    const csRobots = learned.robots && /^\s*content-signal\s*:/im.test(learned.robots) ? (learned.robots.match(/^\s*content-signal\s*:.*/im)?.[0] ?? '').trim() : null;
    const csHeader = home.headers['content-usage'] ?? home.headers['content-signal'] ?? null;
    c.evidence.push(ours`Content Signals: ${csRobots ? ours`robots.txt "${short(csRobots, 80)}"` : csHeader ? ours`header "${short(csHeader, 80)}"` : fixed('none')}`);
    // Web Bot Auth: a signed-agent key directory (HTTP Message Signatures)
    c.evidence.push(ours`Web Bot Auth: ${ok(wba) && !isHtml(wba) ? fixed('/.well-known/http-message-signatures-directory present') : ours`none (${said(wba)})`}`);
    // DNS-AID: an agent-interface TXT record (skipped for local hosts, which cannot have one)
    const host = new URL(base).hostname;
    if (LOCAL_HOST.test(host)) c.evidence.push(ours('DNS-AID: skipped (local host)'));
    else {
      const aid = await Promise.race([
        resolveTxt(`_agent.${host}`).then((recs) => recs.map((r) => r.join('')).find((s) => /^v=aid/i.test(s)) ?? (recs.length ? recs[0].join('') : null), () => null),
        new Promise((res) => setTimeout(() => res('timeout'), 3000)),
      ]).catch(() => null);
      c.evidence.push(ours`DNS-AID (_agent.${host} TXT): ${aid === 'timeout' ? fixed('no answer (3s)') : aid ? ours`"${short(aid, 80)}"` : fixed('none')}`);
    }
    // agent-skills index
    c.evidence.push(ours`agent-skills index: ${ok(skills) && json(skills) ? fixed('/.well-known/agent-skills.json present') : ours`none (${said(skills)})`}`);
    c.status = 'info';
    checks.push(c);
  }

  learned.mcp = mcp.endpoint ? { endpoint: mcp.endpoint, tools: mcp.toolList ?? [] } : null;
  return { origin: base, checks, learned, requests: null };
}

// MCP: a discovery document (server card) at /.well-known, then, if it names a
// Streamable HTTP endpoint, the initialize + tools/list handshake, scoring the
// tools an agent would be offered.
async function mcpCheck(base, at, http, home) {
  const c = check('mcp', 'interfaces', ours('An MCP server is discoverable and its tools are usable'), 3, ['mcp-discovery', 'mcp-tool-descriptions', 'mcp-tool-schemas', 'mcp-tool-naming']);
  const docs = ['/.well-known/mcp.json', '/.well-known/mcp', '/.well-known/mcp/server-card.json', '/.well-known/mcp/server.json'];
  const res = await Promise.all(docs.map((p) => http(at(p))));
  let found = res.map((r) => ({ r, j: json(r) })).find((x) => x.j);
  // (A SEP-2127 server card listed in the AI Catalog, embedded or linked, counts as the card.)
  if (!found) {
    const cat = json(await http(at('/.well-known/ai-catalog.json')));
    const entry = Array.isArray(cat?.entries) ? cat.entries.find((e) => e?.type === 'application/mcp-server-card+json') : null;
    if (entry?.data && typeof entry.data === 'object') found = { r: { url: at('/.well-known/ai-catalog.json') }, j: entry.data };
    else if (entry?.url) { const r = await http(new URL(entry.url, base).href); if (json(r)) found = { r, j: json(r) }; }
    if (found) c.evidence.push(ours(`server card from the AI Catalog (/.well-known/ai-catalog.json)`));
  }
  const linked = ok(home) ? linkTags(home.text).find((l) => /\bmcp\b/i.test(l.rel ?? '')) : null;
  for (const r of res) c.evidence.push(ours`${new URL(r.url).pathname}: ${json(r) ? fixed('JSON') : said(r)}`);
  if (linked) c.evidence.push(ours`<link rel="${linked.rel}" href="${linked.href}">`);
  if (!found && !linked) { c.status = 'fail'; c.score = 0; c.fix = ours('Advertise your MCP server with a server card (SEP-2127: name, description, remotes with the endpoint) listed in /.well-known/ai-catalog.json, or at /.well-known/mcp.json.'); return c; }
  const card = found?.j ?? {};
  // (The card itself and where it was, for mcp-discovery.)
  Object.defineProperty(c, 'card', { value: found ? { card: found.j, from: new URL(found.r.url).pathname } : null, enumerable: false });
  const endpoint = linked?.href ?? card.endpoint ?? card.url ?? card.remotes?.[0]?.url ?? card.transport?.url ?? card.servers?.[0]?.url ?? null;
  const parts = { card: !!(card.name || card.serverInfo?.name), described: !!(card.description || card.serverInfo?.description), endpoint: !!endpoint };
  c.evidence.push(ours`server card: name ${parts.card ? fixed('yes') : fixed('no')}, description ${parts.described ? fixed('yes') : fixed('no')}, endpoint ${endpoint ?? fixed('none')}`);
  let tools = null;
  if (endpoint) tools = await mcpTools(new URL(endpoint, base).href, http).catch((e) => ({ error: e.message }));
  if (tools?.error) c.evidence.push(ours`handshake: ${tools.error}`);
  const q = tools?.list ? toolQuality(tools.list) : null;
  if (q) { c.evidence.push(ours`${q.n} tools: ${q.described}/${q.n} described, ${q.schemas}/${q.n} with an input schema, ${q.named}/${q.n} with a clear name`); c.tools = tools.list.map((t) => t.name); }
  if (endpoint) { c.endpoint = endpoint; Object.defineProperty(c, 'toolList', { value: tools?.list ?? [], enumerable: false }); }
  // (A server that asks for a token before initialize is private, not broken: its tools are not held against it; mcp-hygiene scores its auth.)
  const scores = [parts.card, parts.described, parts.endpoint, ...(tools?.auth ? [] : [!!tools?.list])].map(Number);
  if (q) scores.push(q.score);
  c.score = scores.reduce((a, b) => a + b, 0) / scores.length;
  c.status = c.score >= 0.999 ? 'pass' : 'partial';
  return c;
}

export function toolQuality(list) {
  const n = list.length;
  if (!n) return { n, described: 0, schemas: 0, named: 0, score: 0 };
  const described = list.filter((t) => (t.description ?? '').trim().length >= 20).length;
  const schemas = list.filter((t) => t.inputSchema && typeof t.inputSchema === 'object' && t.inputSchema.type === 'object').length;
  const names = list.map((t) => t.name ?? '');
  const named = names.filter((s, i) => /^[a-z][a-z0-9]*([_-][a-z0-9]+)*$/i.test(s) && s.length <= 64 && names.indexOf(s) === i).length;
  return { n, described, schemas, named, score: (described + schemas + named) / (3 * n) };
}

async function mcpTools(url, http) {
  const headers = { 'content-type': 'application/json', accept: 'application/json, text/event-stream', 'mcp-protocol-version': '2025-06-18' };
  const parse = (r) => {
    if (!ok(r)) throw new Error(ours`${r.url} answered ${r.status || r.error}`);
    const body = /event-stream/.test(r.headers['content-type'] ?? '') ? r.text.split('\n').filter((l) => l.startsWith('data:')).map((l) => l.slice(5)).join('') : r.text;
    return JSON.parse(body);
  };
  const init = await http(url, { method: 'POST', headers, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'wrkr-agent-readiness', version: '1' } } }) });
  if (init.status === 401 || init.status === 403) return { auth: init.status, error: ours`${url} answered ${init.status}: tools need a token (not listed)` };
  parse(init);
  const sid = init.headers['mcp-session-id'];
  const h2 = sid ? { ...headers, 'mcp-session-id': sid } : headers;
  await http(url, { method: 'POST', headers: h2, body: JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) });
  const list = parse(await http(url, { method: 'POST', headers: h2, body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' }) }));
  return { list: list.result?.tools ?? [] };
}

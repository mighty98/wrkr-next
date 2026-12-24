// Drafts of the files an agent looks for, from what a run learned (like Ora's
// `ax generate-files`): llms.txt, a robots.txt section for AI agents, and an MCP
// server card. They are drafts: every line comes from the site checks or the
// reached states, and each file says what it was drawn from. Nothing is
// published; a person reads them and puts them on the site.
import { AI_AGENTS } from './site.js';

const snake = (s) => String(s).normalize('NFKD').replace(/[^\w\s-]/g, '').trim().toLowerCase().replace(/[\s-]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 48);
const oneLine = (s) => String(s ?? '').replace(/\s+/g, ' ').trim();

// result: what agentReadiness returned (its non-enumerable `learned` included).
export function draftFiles(result) {
  const L = result.learned ?? {};
  const app = L.app ?? result.app;
  const origin = new URL(app).origin;
  const host = new URL(app).host;
  const name = oneLine(L.title)?.split(/\s[|:–-]\s/)[0] || host;
  const notes = [];

  // ---- llms.txt ----
  const pages = new Map(); // url -> title
  const signedIn = new Map();
  for (const s of L.facts ?? []) {
    const u = new URL(s.url);
    if (u.origin !== origin || s.signInPage) continue; // (a sign-in page is not content to list)
    const title = oneLine(s.facts?.title) || u.pathname;
    (s.signedIn ? signedIn : pages).set(u.href, title);
  }
  for (const loc of L.sitemapLocs ?? []) if (!pages.has(loc) && pages.size < 30) pages.set(loc, new URL(loc).pathname);
  const llms = [`# ${name}`, '', `> ${oneLine(L.description) || `${name}: describe in one sentence what this site or app does and for whom.`}`, ''];
  if (!L.description) notes.push('llms.txt: the page has no meta description; the summary line is a placeholder to fill in');
  llms.push('## Pages', '');
  for (const [u, t] of [...pages].slice(0, 30)) llms.push(`- [${t}](${u})`);
  if (!pages.size) llms.push(`- [Home](${origin}/)`);
  if (signedIn.size) {
    llms.push('', '## After signing in', '', 'These pages need a signed-in user. An agent acting for a person gets there with delegated access (see Optional), not a typed password.', '');
    for (const [u, t] of [...signedIn].slice(0, 30)) llms.push(`- [${t}](${u})`);
  }
  const forAgents = [];
  if (L.mcp?.endpoint) forAgents.push(`- [MCP server card](${origin}/.well-known/mcp.json): tools for agents`);
  if (L.specUrl) forAgents.push(`- [OpenAPI](${L.specUrl}): the HTTP API`);
  const oauth = result.site?.find((c) => c.id === 'oauth');
  if (oauth?.status === 'pass' || oauth?.status === 'partial') forAgents.push(`- [OAuth metadata](${origin}/.well-known/oauth-authorization-server): delegated access`);
  const docs = result.site?.find((c) => c.id === 'agent-docs');
  if (docs?.authMd) forAgents.push(`- [auth.md](${origin}/auth.md): how agents sign in`);
  if (docs?.pricingMd) forAgents.push(`- [pricing.md](${origin}/pricing.md): plans and prices`);
  if (forAgents.length) llms.push('', '## Optional', '', ...forAgents);
  if (L.llms) notes.push('llms.txt: the site already has one; compare before replacing it');

  // ---- robots.txt section for AI agents ----
  const robots = [
    '# AI agents (wrkr draft). Assistants that fetch a page because a person asked,',
    '# and AI answer engines, are let in. Training crawlers are your choice: see below.',
    ...AI_AGENTS.filter((a) => a.kind !== 'training').map((a) => `User-agent: ${a.token}`),
    'Allow: /',
    '',
    `# Training crawlers (${AI_AGENTS.filter((a) => a.kind === 'training').map((a) => a.token).join(', ')}):`,
    '# allowing or blocking them does not change the agent-readiness score.',
    '# To block them, uncomment:',
    ...AI_AGENTS.filter((a) => a.kind === 'training').map((a) => `# User-agent: ${a.token}`),
    '# Disallow: /',
  ];
  const sitemap = L.sitemap ?? (L.sitemapLocs?.length ? `${origin}/sitemap.xml` : null);
  if (sitemap) robots.push('', `Sitemap: ${sitemap}`);
  else notes.push('robots-ai.txt: no sitemap was found; add a "Sitemap:" line once you publish one');
  if (L.robots) notes.push('robots-ai.txt: merge this section into your robots.txt; groups for the same agent must not repeat');

  // ---- MCP server card ----
  let tools = (L.mcp?.tools ?? []).map((t) => ({ name: t.name, description: t.description ?? '', inputSchema: t.inputSchema ?? { type: 'object' } }));
  let from = 'the MCP server\'s own tools/list';
  if (!tools.length) {
    const seen = new Map();
    for (const s of L.facts ?? []) for (const t of [...(s.facts?.webmcp?.tools ?? []), ...(s.facts?.webmcp?.declarative ?? [])]) if (t.name && !seen.has(t.name)) seen.set(t.name, { name: t.name, description: t.description ?? '', inputSchema: { type: 'object' } });
    tools = [...seen.values()];
    from = 'WebMCP tools the pages registered';
  }
  if (!tools.length) { tools = formTools(L.facts ?? []); from = 'forms on the reached pages (a submit button and its labelled fields): candidates to wire to your API'; }
  const card = {
    $comment: `wrkr draft for /.well-known/mcp.json. Tools drawn from ${from}. Check every tool before publishing; never expose a tool that acts without the user's consent.`,
    name: snake(name) || snake(host),
    title: name,
    description: oneLine(L.description) || `Tools for ${name}.`,
    endpoint: L.mcp?.endpoint ?? '/mcp',
    transport: 'streamable-http',
    ...(oauth?.status === 'pass' || oauth?.status === 'partial' ? { authorization: { type: 'oauth2', metadata: `${origin}/.well-known/oauth-authorization-server` } } : {}),
    tools: tools.slice(0, 20),
  };
  if (!L.mcp?.endpoint) notes.push('mcp.json: no MCP server was found; "/mcp" is a placeholder endpoint');
  if (!tools.length) notes.push('mcp.json: no tool could be drawn from the run (no MCP or WebMCP tools, no forms with labelled fields)');

  return {
    files: { 'llms.txt': `${llms.join('\n')}\n`, 'robots-ai.txt': `${robots.join('\n')}\n`, 'mcp.json': `${JSON.stringify(card, null, 2)}\n` },
    notes,
  };
}

// A candidate tool for each form seen: a submit button and the labelled fields
// that share its box (the facts' `context`). Password fields are never included.
export function formTools(states) {
  const out = new Map();
  for (const s of states) {
    if (s.signInPage) continue; // (signing in is OAuth's job, not a tool's)
    const cs = s.facts?.controls ?? [];
    for (const b of cs) {
      const submit = (b.tag === 'button' && (b.type ?? 'submit') === 'submit') || (b.tag === 'input' && b.type === 'submit');
      if (!submit || !b.name) continue;
      const fields = cs.filter((f) => f.label && f.context === b.context && f.type !== 'password' && f.name && f.label.labelled);
      if (!fields.length) continue;
      const toolName = snake(b.name);
      if (!toolName || out.has(toolName)) continue;
      const properties = {};
      for (const f of fields) properties[snake(f.name) || `field_${f.i}`] = { type: f.type === 'number' || f.role === 'spinbutton' || f.role === 'slider' ? 'number' : f.role === 'checkbox' || f.role === 'switch' ? 'boolean' : 'string', description: f.name };
      out.set(toolName, { name: toolName, description: `${b.name} (the form on ${new URL(s.url).pathname}${s.signedIn ? ', signed in' : ''}). Draft: describe what it does and what it changes.`, inputSchema: { type: 'object', properties } });
    }
  }
  return [...out.values()];
}

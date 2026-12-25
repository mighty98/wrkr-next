// The agent readiness summary (ARD draft) for `wrkr agent --ard`: what an
// agent can and cannot do on the site, each line traced to a check, with the
// fixes ranked by points. Built only from an existing result (run.js), so it
// adds no requests and no judgement of its own.

// What each site check, when it passes, lets an agent do.
const CAN = {
  'bot-wall': 'reach the site without a challenge or bot wall',
  'content-no-js': 'read the content without running JavaScript',
  'robots-ai': 'fetch pages for a person or an answer engine (robots.txt lets user and search agents in)',
  'llms-txt': 'find the key pages through /llms.txt',
  sitemap: 'list every page through the sitemap',
  'structured-data': 'tell what the site is from its JSON-LD and metadata',
  markdown: 'get pages as markdown',
  mcp: 'call the site\'s MCP tools',
  'mcp-discovery': 'discover the MCP server from the domain (server card, AI Catalog, registry)',
  'mcp-hygiene': 'recover from MCP mistakes (JSON-RPC errors) and learn how to authorize',
  oauth: 'get delegated, revocable access through OAuth instead of a password',
  openapi: 'read a description of the API',
  'api-hygiene': 'use the REST API safely (rate limits, readable errors, pages, idempotent writes)',
  graphql: 'query the GraphQL API with a known schema and readable errors',
  'dev-portal': 'find the developer docs and a machine-readable spec from the site',
  redirects: 'follow links without loops, long chains or sign-in walls',
  webmcp: 'call WebMCP tools registered by the page',
};

// What each state check, when it falls short, keeps an agent from doing.
const CANNOT_STATE = {
  named: 'find some controls by name (they have none)',
  unique: 'tell some controls apart (same name, same context)',
  native: 'see some clickable elements (no role: not real controls)',
  labels: 'fill some fields reliably (no label, or a placeholder only)',
  meaningful: 'know what some controls do (their names do not say it, as an AI judged)',
  injection: 'trust the page: it hides text addressed to AI agents',
  structure: 'navigate by landmarks and headings',
};

const pts = (c) => (c.points?.max ? `, ${c.points.earned}/${c.points.max} points` : '');

export function ardOf(r) {
  const can = [], cannot = [], notApplicable = [], info = [];
  for (const c of r.site ?? []) {
    if (c.status === 'info') { info.push({ check: c.id, title: c.title, evidence: c.evidence?.[0] ?? null }); continue; }
    if (c.status === 'na' || c.score === null || c.score === undefined) { notApplicable.push({ check: c.id, why: c.evidence?.at(-1) ?? 'does not apply' }); continue; }
    const what = CAN[c.id] ?? c.title;
    if (c.status === 'pass') can.push({ check: c.id, what, ...(c.id === 'mcp' && c.tools && { tools: c.tools }) });
    else cannot.push({ check: c.id, what: `${c.status === 'partial' ? 'fully ' : ''}${what}`, status: c.status, score: Math.round(c.score * 100), points: c.points ?? null, fix: c.fix ?? null, evidence: (c.evidence ?? []).slice(0, 3) });
  }
  const scored = (r.states ?? []).filter((s) => s.score !== null && s.score !== undefined);
  const full = scored.filter((s) => s.score >= 100);
  if (scored.length) {
    if (full.length) can.push({ check: 'states', what: `operate ${full.length} of ${scored.length} screens fully by name${full.some((s) => s.signedIn) ? ' (signed-in screens included)' : ''}` });
    for (const m of r.operability ?? []) if (m.failingIn) cannot.push({ check: `states:${m.id}`, what: `${CANNOT_STATE[m.id] ?? m.title} on ${m.failingIn} of ${m.states} screens`, score: m.mean, states: m.failing ?? [], fix: (r.next ?? []).find((n) => n.where === 'states' && n.check === m.id)?.fix ?? null });
  }
  const tasks = (r.states ?? []).flatMap((s) => (s.tasks ?? []).map((t) => ({ id: t.id, goal: t.goal, state: s.label, verdict: t.verdict, why: t.why ?? null })));
  const json = {
    tool: 'wrkr agent-readiness', kind: 'ard-draft', schema: 1, app: r.app, generated: r.generated, score: r.score, grade: r.grade,
    ...(r.judged?.note && { judged: r.judged.note }),
    ...(r.uncapped !== r.score && { uncapped: r.uncapped, caps: (r.caps ?? []).map((c) => c.why) }),
    screens: { scored: scored.length, signedIn: scored.filter((s) => s.signedIn).length, fullyOperable: full.length },
    can, cannot, notApplicable, info, tasks,
    fixes: (r.next ?? []).slice(0, 10).map((n) => ({ gain: n.gain, check: n.check, where: n.where, ...(n.states && { states: n.states }), fix: n.fix })),
  };
  return { json, markdown: ardMarkdown(json, r) };
}

function ardMarkdown(a, r) {
  const L = [];
  L.push(`# Agent readiness: ${a.app}`, '');
  L.push(`> Score ${a.score}/100, grade ${a.grade}${a.uncapped !== undefined ? ` (capped from ${a.uncapped}: ${a.caps.join('; ')})` : ''}${a.judged ? `, ${a.judged}` : ''}. ${a.screens.scored ? `${a.screens.scored} screens looked at (${a.screens.signedIn} signed in), ${a.screens.fullyOperable} fully operable by an agent.` : 'Front door only: no screen was rendered.'} Draft by wrkr agent on ${String(a.generated ?? '').slice(0, 10)}; every line comes from a check in agent-readiness.json.`, '');
  L.push('## What an agent can do', '');
  if (a.can.length) for (const x of a.can) L.push(`- ${cap(x.what)}${x.tools ? `: ${x.tools.slice(0, 8).join(', ')}` : ''} (\`${x.check}\`)`);
  else L.push('- Nothing scored passes yet.');
  L.push('', '## What an agent cannot do yet', '');
  if (a.cannot.length) for (const x of a.cannot) {
    const c = (r.site ?? []).find((s) => s.id === x.check);
    L.push(`- ${cap(x.what)} (\`${x.check}\`, ${x.score}%${c ? pts(c) : ''})${x.fix ? `\n  - Fix: ${x.fix}` : ''}`);
  }
  else L.push('- Nothing found.');
  if (a.tasks.length) {
    L.push('', '## Agent tasks', '');
    for (const t of a.tasks) L.push(`- ${t.verdict}: ${t.goal} (${t.id}, on ${t.state})${t.why ? `: ${t.why}` : ''}`);
  }
  if (a.fixes.length) {
    L.push('', '## Fixes, by points won back', '');
    for (const [i, f] of a.fixes.entries()) L.push(`${i + 1}. +${f.gain} \`${f.check}\`${f.states ? ` (${f.states} screens)` : ''}: ${f.fix}`);
  }
  if (a.notApplicable.length) L.push('', '## Not applicable', '', ...a.notApplicable.map((x) => `- \`${x.check}\`: ${x.why}`));
  return `${L.join('\n')}\n`;
}

const cap = (s) => s.charAt(0).toUpperCase() + s.slice(1);

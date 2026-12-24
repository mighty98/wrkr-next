// robots.txt (RFC 9309): groups, the group that applies to a user agent, and
// whether a path is allowed. Pure functions, no I/O.
//
// Group choice: the group whose user-agent line is the longest case-insensitive
// match of the agent's product token; otherwise the "*" group; otherwise
// everything is allowed. Rule choice: the longest matching path wins; on a tie,
// Allow wins. "*" matches any run of characters, "$" anchors the end.

export function parseRobots(text) {
  const groups = [];
  const sitemaps = [];
  let cur = null;
  let lastWasAgent = false;
  for (const raw of String(text ?? '').split(/\r?\n/)) {
    const line = raw.replace(/#.*/, '').trim();
    if (!line) continue;
    const m = line.match(/^([A-Za-z-]+)\s*:\s*(.*)$/);
    if (!m) continue;
    const key = m[1].toLowerCase();
    const value = m[2].trim();
    if (key === 'sitemap') { if (value) sitemaps.push(value); continue; }
    if (key === 'user-agent') {
      if (!cur || !lastWasAgent) { cur = { agents: [], rules: [] }; groups.push(cur); }
      cur.agents.push(value.toLowerCase());
      lastWasAgent = true;
      continue;
    }
    lastWasAgent = false;
    if (!cur) continue;
    if (key === 'allow' || key === 'disallow') cur.rules.push({ allow: key === 'allow', path: value });
  }
  return { groups, sitemaps };
}

// The rules that apply to `agent` (its product token, e.g. "GPTBot"). Every
// group naming the same best agent string is merged, as RFC 9309 asks.
export function groupFor(robots, agent) {
  const token = agent.toLowerCase();
  let best = -1;
  for (const g of robots.groups) for (const a of g.agents) if (a !== '*' && token.includes(a) && a.length > best) best = a.length;
  const pick = best >= 0
    ? robots.groups.filter((g) => g.agents.some((a) => a !== '*' && token.includes(a) && a.length === best))
    : robots.groups.filter((g) => g.agents.includes('*'));
  if (!pick.length) return { matched: null, rules: [] };
  return { matched: best >= 0 ? pick[0].agents.find((a) => token.includes(a) && a.length === best) : '*', rules: pick.flatMap((g) => g.rules) };
}

const toRegex = (p) => {
  const end = p.endsWith('$');
  const body = (end ? p.slice(0, -1) : p).split('*').map((s) => s.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('.*');
  return new RegExp(`^${body}${end ? '$' : ''}`);
};

export function allowed(robots, agent, path = '/') {
  const { matched, rules } = groupFor(robots, agent);
  let win = null;
  for (const r of rules) {
    if (r.path === '') continue; // "Disallow:" with no path allows everything
    if (!toRegex(r.path).test(path)) continue;
    const len = r.path.length;
    if (!win || len > win.len || (len === win.len && r.allow && !win.allow)) win = { len, allow: r.allow, path: r.path };
  }
  return { allowed: win ? win.allow : true, group: matched, rule: win ? `${win.allow ? 'Allow' : 'Disallow'}: ${win.path}` : null };
}

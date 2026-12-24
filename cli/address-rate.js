// Address rate: did authors act on the wrkr's pull-request comments before merge?
// The method of Martian's online benchmark, Bugbot's resolution rate and Greptile's address
// rate, on the repository's own history: for every inline comment the wrkr posted on a merged
// pull request, compare the commit it was posted on with the head that was merged. The comment
// counts as addressed when those commits changed the lines it flagged (or deleted its file).
// Comments whose commit was force-pushed away are not counted. GitHub only (the Action);
// read-only: it needs `pull-requests: read` and `contents: read`.

const FINDING_RE = /wrkr:finding ([^\s)]+)/;
const HEAD_RE = /^\*\*([^*]+)\*\* \((critical|high|medium|low|info)\): (.+)$/m;
const CHECKS = { Review: 'review', 'Code review': 'review', Security: 'security', Accessibility: 'accessibility', 'Agent readiness': 'agent_readiness', 'Test & verify': 'verify' };
const DAY = 86_400_000;

export const ADDRESS_METHOD = "A comment counts as addressed when the commits pushed after it, up to the merge, changed the lines it flagged (or deleted its file). The same method as Martian's online benchmark, Bugbot's resolution rate and Greptile's address rate. Only inline comments on merged pull requests count; comments whose commit was force-pushed away are left out.";

/** Old-side line ranges a unified diff patch changed ([start, end], inclusive). */
export function changedRanges(patch) {
  const out = [];
  for (const m of String(patch || '').matchAll(/^@@ -(\d+)(?:,(\d+))? \+\d+(?:,\d+)? @@/gm)) {
    const start = Number(m[1]), count = m[2] === undefined ? 1 : Number(m[2]);
    if (count > 0) out.push([start, start + count - 1]);
  }
  return out;
}

/** One inline comment, as the wrkr posted it: check, severity, title, file, lines, commit. Null for anything else. */
export function commentOf(c) {
  const id = FINDING_RE.exec(c.body || '')?.[1];
  if (!id || c.in_reply_to_id) return null;
  const head = HEAD_RE.exec(c.body);
  const line = c.original_line ?? c.line;
  if (!c.path || !line || !c.original_commit_id) return null;
  return { id, check: CHECKS[head?.[1]] ?? (head?.[1] || 'review').toLowerCase(), severity: head?.[2] ?? 'medium', title: (head?.[3] ?? '').slice(0, 200),
    file: c.path, line: Number(line), start: Number(c.original_start_line ?? line), sha: c.original_commit_id, at: c.created_at };
}

/** Whether a compare from the comment's commit to the merged head touched its lines; null when not measurable. */
export function touched(comment, compare) {
  if (!compare) return null;
  const file = (compare.files || []).find((f) => f.filename === comment.file || f.previous_filename === comment.file);
  if (!file) return false;
  if (file.status === 'removed') return true;
  if (file.patch === undefined) return file.changes > 0 ? null : false; // too large for the API to show: unknown
  return changedRanges(file.patch).some(([a, b]) => a <= comment.line && b >= comment.start);
}

export function weekOf(iso) {
  const d = new Date(iso);
  const day = (d.getUTCDay() + 6) % 7;
  return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() - day)).toISOString().slice(0, 10);
}

const rate = (items) => ({ comments: items.length, addressed: items.filter((x) => x.addressed).length, rate: items.length ? Math.round((items.filter((x) => x.addressed).length / items.length) * 1000) / 1000 : null });
function by(items, key) {
  const out = {};
  for (const x of items) (out[x[key]] ??= []).push(x);
  return Object.fromEntries(Object.entries(out).map(([k, v]) => [k, rate(v)]));
}

/** The last `weeks` weeks (oldest first, empty weeks kept) and the total, per check and severity. */
export function weekly(records, weeks, now = new Date().toISOString()) {
  const last = weekOf(now);
  const list = Array.from({ length: weeks }, (_, i) => new Date(Date.parse(last) - (weeks - 1 - i) * 7 * DAY).toISOString().slice(0, 10));
  const inRange = records.filter((r) => weekOf(r.merged_at) >= list[0]);
  return {
    method: ADDRESS_METHOD,
    total: { ...rate(inRange), by_check: by(inRange, 'check'), by_severity: by(inRange, 'severity') },
    weeks: list.map((week) => {
      const items = inRange.filter((r) => weekOf(r.merged_at) === week);
      return { week, pull_requests: new Set(items.map((r) => r.pr)).size, ...rate(items), by_check: by(items, 'check'), by_severity: by(items, 'severity') };
    }),
  };
}

function github({ token, repo, api = 'https://api.github.com', fetch: doFetch = globalThis.fetch }) {
  const req = async (path) => {
    const res = await doFetch(path.startsWith('http') ? path : `${api}${path}`, { headers: { authorization: `Bearer ${token}`, accept: 'application/vnd.github+json', 'x-github-api-version': '2022-11-28', 'user-agent': 'wrkr' } });
    if (res.status === 404) return null;
    if (!res.ok) throw new Error(`GitHub GET ${path} -> ${res.status}`);
    return res.json();
  };
  const all = async (path, stop = () => false) => {
    const out = [];
    for (let page = 1; page <= 30; page += 1) {
      const items = await req(`${path}${path.includes('?') ? '&' : '?'}per_page=100&page=${page}`) || [];
      out.push(...items);
      if (items.length < 100 || stop(items)) break;
    }
    return out;
  };
  return { req, all, repo };
}

/**
 * The repository's address-rate records for pull requests merged in the last `weeks` weeks.
 * One compare per (pull request, commit a comment was posted on).
 */
export async function addressRecords({ token, repo, api, weeks = 8, now = new Date().toISOString(), fetch: doFetch, log = () => {} }) {
  const gh = github({ token, repo, api, fetch: doFetch });
  const since = new Date(Date.parse(weekOf(now)) - (weeks - 1) * 7 * DAY).toISOString();
  const pulls = (await gh.all(`/repos/${repo}/pulls?state=closed&sort=updated&direction=desc`, (items) => items.at(-1)?.updated_at < since))
    .filter((p) => p.merged_at && p.merged_at >= since);
  const records = [];
  let skipped = 0;
  for (const pull of pulls) {
    const comments = (await gh.all(`/repos/${repo}/pulls/${pull.number}/comments`)).map(commentOf).filter(Boolean);
    const seen = new Set(), compares = new Map();
    for (const c of comments) {
      if (seen.has(c.id)) continue; // the same finding posted again on a later push: its first comment counts
      seen.add(c.id);
      if (!compares.has(c.sha)) {
        let compare = null;
        if (c.sha === pull.head.sha) compare = { files: [] };
        else {
          compare = await gh.req(`/repos/${repo}/compare/${c.sha}...${pull.head.sha}`).catch(() => null);
          // A force push: the comment's commit is not in the merged history.
          if (compare && compare.merge_base_commit?.sha !== c.sha) compare = null;
        }
        compares.set(c.sha, compare);
      }
      const t = touched(c, compares.get(c.sha));
      if (t === null) { skipped += 1; continue; }
      records.push({ pr: pull.number, check: c.check, severity: c.severity, title: c.title, file: c.file, line: c.line, posted_sha: c.sha, posted_at: c.at,
        merged_sha: pull.head.sha, merged_at: pull.merged_at, touched: t, addressed: t });
    }
  }
  log(`wrkr address-rate: ${pulls.length} merged pull requests, ${records.length} comments${skipped ? `, ${skipped} not measurable (force-pushed or too large)` : ''}`);
  return { records, pulls: pulls.length, skipped };
}

const pct = (r) => (r === null || r === undefined ? '–' : `${Math.round(r * 100)}%`);

export function addressMarkdown(result) {
  const t = result.total;
  const L = ['## the wrkr: comments acted on', '', t.comments
    ? `**${pct(t.rate)}** of ${t.comments} comments on merged pull requests were addressed before merge (${t.addressed}).`
    : 'No merged pull requests with wrkr comments in this period.', ''];
  if (t.comments) {
    L.push('| Week of | Pull requests | Comments | Addressed | Rate |', '|---|---|---|---|---|');
    for (const w of result.weeks) L.push(`| ${w.week} | ${w.pull_requests} | ${w.comments} | ${w.addressed} | ${pct(w.rate)} |`);
    const line = (o) => Object.entries(o).map(([k, v]) => `${k} ${pct(v.rate)} (${v.addressed}/${v.comments})`).join(' · ');
    L.push('', `By check: ${line(t.by_check)}`, '', `By severity: ${line(t.by_severity)}`);
  }
  L.push('', `<sub>${ADDRESS_METHOD}</sub>`);
  return L.join('\n');
}

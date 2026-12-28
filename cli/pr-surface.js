// The one PR surface, for `--post` (wrkr review --pr 12 --post, or in your own CI):
// exactly one status named "the wrkr", one summary comment edited in place, and inline comments
// across checks (highest severity first, at most pr.max_inline, never the same finding twice).
// Works on every git host through cli/githost (the host's own token; nothing goes to the wrkr).
import { spawnSync } from 'node:child_process';
import { createHost, detectHost, describeHost, withGhToken } from './githost/index.js';
import { walkthroughMarkdown, assessmentLine } from './walkthrough.js';
import { QUESTIONS, asideTexts, keptAt, openTexts, notListedLine, questionLines, gapsOf, unsure } from './runs.js';

const MARK = 'wrkr:state';
const STATE_RE = /<!-- wrkr:state (\{.*?\}) -->|\[\/\/\]: # \(wrkr:state (\{.*?\})\)/s;
const FINDING_RE = /wrkr:finding ([A-Za-z0-9._:-]+)/g;
const MAX = 60000;
const ORDER = ['critical', 'high', 'medium', 'low', 'info'];
const LABEL = { review: 'Review', security: 'Security', accessibility: 'Accessibility', 'agent-readiness': 'Agent readiness', agent_readiness: 'Agent readiness', verify: 'Test & verify' };
const norm = (c) => (c === 'agent-readiness' ? 'agent_readiness' : c);
const esc = (s) => String(s ?? '').replace(/\|/g, '\\|').replace(/\r?\n/g, ' ');

/** The status of "the wrkr": failure when a check in block_on blocks; neutral when one of them could not run, or when any check left something open. */
export function conclusion(runs, blockOn = ['review', 'security']) {
  const gated = runs.filter((r) => blockOn.includes(norm(r.check)));
  const failing = gated.filter((r) => r.summary.blocking > 0), open = runs.filter((r) => unsure(r.summary)), says = (r) => `${LABEL[r.check]}: ${r.summary.headline}`;
  // What is open is told beside every result, whatever else was found or did not run.
  const beside = (named) => open.filter((r) => !named.includes(r)).map(says);
  if (failing.length) return { conclusion: 'failure', why: [...failing.map((r) => (open.includes(r) ? says(r) : `${LABEL[r.check]}: ${r.summary.blocking} blocking`)), ...beside(failing)].join('; ') };
  const notRun = gated.filter((r) => r.summary.status === 'error' || r.summary.status === 'skipped');
  if (notRun.length) return { conclusion: 'neutral', why: [...notRun.map((r) => `${LABEL[r.check]} did not run: ${r.summary.note ?? r.summary.status}`), ...beside(notRun)].join('; ') };
  if (open.length) return { conclusion: 'neutral', open: true, why: open.map(says).join('; ') };
  return { conclusion: 'success', why: 'nothing blocks' };
}

/** Findings that can go on a line: in a changed file, sorted by severity, capped. */
export function inlineCandidates(runs, { changed = null, max = 10 } = {}) {
  const all = runs.flatMap((r) => r.findings.filter((f) => f.file && f.line && !f.dismissed && !f.merged_into && (!changed || changed.has(f.file))));
  all.sort((a, b) => ORDER.indexOf(a.severity) - ORDER.indexOf(b.severity));
  return all.slice(0, max);
}

/** A fix that replaces some whole lines, read from its patch: { start, end, text }; null when it is anything else. */
export function replaced(patch) {
  const hunks = String(patch ?? '').split(/^(?=@@ )/m).filter((h) => h.startsWith('@@ '));
  if (hunks.length !== 1) return null;
  const [head, ...body] = hunks[0].replace(/\n$/, '').split('\n'), at = /^@@ -(\d+)/.exec(head);
  const lines = body.filter((l) => !l.startsWith('\\')), from = lines.findIndex((l) => /^[-+]/.test(l)), to = lines.findLastIndex((l) => /^[-+]/.test(l));
  if (!at || from < 0) return null;
  const mid = lines.slice(from, to + 1), old = mid.filter((l) => !l.startsWith('+')), now = mid.filter((l) => !l.startsWith('-'));
  if (!old.length) return null;   // only adds lines: there is nothing to put the suggestion on
  const start = +at[1] + from;
  return { start, end: start + old.length - 1, text: now.map((l) => l.slice(1)).join('\n') };
}

/** One finding as a line comment for a host: { path, line, startLine?, body, plain }; plain is for a host that refuses the lines. */
export function inlineComment(f, { html = true, suggestion = 'plain' } = {}) {
  const plain = { path: f.file, line: f.line, body: inlineBody(f, { html }) }, s = suggestion === 'plain' ? null : replaced(f.fix?.patch);
  if (!s || f.line < s.start || f.line > s.end) return plain;
  const fence = '`'.repeat(Math.max(3, ...(s.text.match(/`{3,}/g) ?? []).map((x) => x.length + 1)));
  const says = suggestion === 'gitlab' ? `suggestion:-${f.line - s.start}+${s.end - f.line}` : 'suggestion';
  const body = inlineBody(f, { html, fix: `${fence}${says}\n${s.text}\n${fence}` });
  // GitLab counts from the line the comment is on; the others put the comment on the lines themselves
  return suggestion === 'gitlab' ? { ...plain, body, plain } : { path: f.file, line: s.end, ...(s.end > s.start ? { startLine: s.start } : {}), body, plain };
}

export function inlineBody(f, { html = true, fix = null } = {}) {
  const L = [`**${LABEL[f.check] ?? f.check}** (${f.severity}): ${f.title}`];
  if (f.message) L.push('', f.message);
  if (f.related?.length) L.push('', 'Same cause:', ...f.related.map((x) => `- ${LABEL[x.check] ?? x.check}: ${x.title}${x.url ? ` (${x.url})` : ''}`));
  if (fix) L.push('', 'Suggested change. Nobody has tested it yet:', '', fix);
  else if (f.fix?.patch) L.push('', 'Fix:', '```diff', f.fix.patch.trim(), '```');
  else if (f.fix?.description) L.push('', `Fix: ${f.fix.description}`);
  L.push('', html ? `<sub>${f.how_checked ?? ''}</sub> <!-- wrkr:finding ${f.id} -->` : `[//]: # (wrkr:finding ${f.id})`);
  return L.join('\n');
}

export function surfaceSummary(runs, { html = true, runUrl = '', blockOn = ['review', 'security'], inlined = new Set(), state = { v: 1 } } = {}) {
  const c = conclusion(runs, blockOn);
  const head = c.conclusion === 'failure' ? 'Blocking problems found' : c.conclusion === 'neutral' ? (c.open ? 'Nothing blocks this change, and not all of it was checked' : 'Some checks did not run') : 'Nothing blocks this change';
  const L = ['## the wrkr', '', `**${head}.** ${c.why}.`, ''];
  // The walkthrough from the code review's own model call: what the change does, file by file, risk areas.
  const walk = runs.find((r) => norm(r.check) === 'review' && r.walkthrough)?.walkthrough;
  const assess = runs.find((r) => norm(r.check) === 'review' && r.assessment)?.assessment;
  if (assess) L.push(assessmentLine(assess), '');
  if (walk) L.push(...walkthroughMarkdown(walk, { html }), '', '### Checks', '');
  L.push('| Check | Result | Problems | How checked | AI | Cost |', '|---|---|---|---|---|---|');
  for (const r of runs) {
    const s = r.summary;
    const result = s.status === 'skipped' ? `not run: ${esc(s.note)}` : s.status === 'error' ? `error: ${esc(s.note)}` : s.blocking ? `fails (${s.blocking} at ${s.fail_on} or worse)${unsure(s) ? ', and not all checked' : ''}` : unsure(s) ? 'not all checked' : 'passes';
    const how = [...new Set(r.findings.map((f) => f.how_checked).filter(Boolean))].join(', ') || '-';
    L.push(`| ${LABEL[r.check] ?? r.check}${blockOn.includes(norm(r.check)) ? '' : ' (informational)'} | ${result} | ${s.findings} | ${esc(how)} | ${esc(r.ai?.label ?? 'no AI')} | ${r.cost?.usd ? `$${r.cost.usd.toFixed(2)}` : '$0'} |`);
  }
  const rest = runs.flatMap((r) => r.findings).filter((f) => !inlined.has(f.id) && !f.dismissed && !f.merged_into).sort((a, b) => ORDER.indexOf(a.severity) - ORDER.indexOf(b.severity));
  if (rest.length) {
    L.push('', ...(html ? [`<details><summary><b>${rest.length} more problem${rest.length === 1 ? '' : 's'}</b> (not on a changed line, or over the inline limit)</summary>`, ''] : [`### ${rest.length} more problems`, '']));
    L.push('| Severity | Check | Problem | Where |', '|---|---|---|---|');
    for (const f of rest.slice(0, 100)) L.push(`| ${f.severity} | ${LABEL[f.check] ?? f.check} | ${esc(f.title)} | ${f.file ? `\`${f.file}${f.line ? `:${f.line}` : ''}\`` : esc(f.url ?? '')} |`);
    if (rest.length > 100) L.push('', `…and ${rest.length - 100} more in this build's report.`);
    if (html) L.push('', '</details>');
  }
  const less = runs.flatMap((r) => r.less ?? []);
  if (less.length) L.push('', ...(html ? ['<details><summary><b>Less important</b></summary>', ''] : ['### Less important', '']), ...less.map((f) => `- ${esc(`${f.title} (${f.file}:${f.line}): ${f.message}`)}`), ...(html ? ['', '</details>'] : []));
  const small = runs.reduce((n, r) => n + (r.summary.less_important ?? 0), 0);
  if (small) L.push('', notListedLine(small));
  // (asked, not claimed: they stay in the summary and never become a comment on a line)
  const asked = runs.flatMap((r) => questionLines(r.details?.questions));
  if (asked.length) L.push('', ...(html ? [`<details><summary><b>${QUESTIONS}</b></summary>`, ''] : [`### ${QUESTIONS}`, '']), ...asked.map((q) => `- ${esc(q)}`), ...(html ? ['', '</details>'] : []));
  for (const [title, lines] of gapsOf(runs)) L.push('', `**${title}**`, '', ...lines.map((g) => `- ${esc(g)}`));
  // (The first line names the first of what has the same reason.)
  const left = runs.flatMap((r) => { const l = r.details?.open ?? [], all = openTexts(l, 20, `${keptAt(r)} of this build`); return all.join() === openTexts(l).join() ? [] : all; });
  if (left.length) L.push('', ...(html ? ['<details><summary><b>Open</b></summary>', ''] : ['### Open', '']), ...left.map((x) => `- ${esc(x)}`), ...(html ? ['', '</details>'] : []));
  for (const [title, lines] of runs.flatMap((r) => asideTexts(r.details?.aside ?? [], 20, `${keptAt(r)} of this build`))) L.push('', ...(html ? [`<details><summary><b>${title}</b></summary>`, ''] : [`### ${title}`, '']), ...lines.map((x) => `- ${esc(x)}`), ...(html ? ['', '</details>'] : []));
  const learned = runs.flatMap((r) => r.findings).filter((f) => f.learned).length;
  if (learned) L.push('', `${learned} finding${learned === 1 ? ' is' : 's are'} skipped: ${learned === 1 ? 'it matches' : 'they match'} what this repository learned from dismissals (\`wrkr learnings\`, .wrkr/learnings.json).`);
  L.push('', `${html ? '<sub>' : '*'}One comment, updated on every push.${runUrl ? ` [Build](${runUrl}).` : ''} Settings: .wrkr.yml (pr.block_on, pr.max_inline).${html ? '</sub>' : '*'}`);
  L.push(html ? `<!-- ${MARK} ${JSON.stringify(state)} -->` : `[//]: # (${MARK} ${JSON.stringify(state)})`);
  let md = L.join('\n');
  if (md.length > MAX) md = md.slice(0, MAX - 400) + '\n\n…cut to fit the comment limit.\n' + L[L.length - 1];
  return md;
}

function buildUrl(env) {
  if (env.GITHUB_RUN_ID && env.GITHUB_SERVER_URL) return `${env.GITHUB_SERVER_URL}/${env.GITHUB_REPOSITORY}/actions/runs/${env.GITHUB_RUN_ID}`;
  if (env.CI_JOB_URL) return env.CI_JOB_URL;
  if (env.BITBUCKET_BUILD_NUMBER && env.BITBUCKET_GIT_HTTP_ORIGIN) return `${env.BITBUCKET_GIT_HTTP_ORIGIN}/pipelines/results/${env.BITBUCKET_BUILD_NUMBER}`;
  if (env.SYSTEM_COLLECTIONURI && env.BUILD_BUILDID) return `${env.SYSTEM_COLLECTIONURI}${encodeURIComponent(env.SYSTEM_TEAMPROJECT || '')}/_build/results?buildId=${env.BUILD_BUILDID}`;
  return '';
}

/**
 * Put the runs on the pull request. opts: { pr, host (kind), config (effective .wrkr.yml) };
 * deps: { env, remoteUrl, log, host (adapter, for tests) }. Returns { posted, conclusion, inline }.
 */
export async function postSurface(runs, opts = {}, deps = {}) {
  const env = deps.env ?? process.env;
  const log = deps.log ?? ((m) => console.error(m));
  const pr = opts.config?.pr ?? {};
  const mode = pr.comments ?? 'inline', max = pr.max_inline ?? 10, blockOn = pr.block_on ?? ['review', 'security'];
  const c = conclusion(runs, blockOn);
  let host = deps.host, number = opts.pr ? Number(opts.pr) : null;
  if (!host) {
    let remoteUrl = deps.remoteUrl;
    if (remoteUrl === undefined) { const r = spawnSync('git', ['remote', 'get-url', 'origin'], { encoding: 'utf8' }); remoteUrl = r.status === 0 ? r.stdout.trim() : null; }
    const d = withGhToken(detectHost(opts.host ? { ...env, WRKR_GIT_HOST: opts.host } : env, { remoteUrl, pr: opts.pr }));
    log(`wrkr: ${describeHost(d)}`);
    if (!d?.number) { log('wrkr: not a pull request build (no PR number: give --pr N); nothing posted'); return { posted: false, conclusion: c.conclusion, inline: 0 }; }
    host = createHost(d); number = d.number;
  }
  const info = await host.getPr(number);
  const html = host.flavor?.html !== false;
  let inlined = new Set(), postedInline = 0;
  if (mode === 'inline' && max > 0) {
    let changed = null;
    try { changed = new Set((await host.changedFiles(number)).map((f) => (typeof f === 'string' ? f : f.path))); } catch (e) { log(`wrkr: could not list changed files (${e.message}); inline comments skipped`); }
    if (changed) {
      const picks = inlineCandidates(runs, { changed, max });
      inlined = new Set(picks.map((f) => f.id));
      const already = new Set();
      for (const b of await host.inlineBodies(number)) for (const m of String(b).matchAll(FINDING_RE)) already.add(m[1]);
      const fresh = picks.filter((f) => !already.has(f.id));
      if (fresh.length) {
        const r = await host.postInline(number, info, fresh.map((f) => inlineComment(f, { html, suggestion: host.flavor?.suggestion })), '');
        postedInline = r?.posted ?? fresh.length;
      }
    }
  }
  const md = surfaceSummary(runs, { html, runUrl: buildUrl(env), blockOn, inlined, state: { v: 1, sha: info.headSha } });
  if (mode !== 'off') {
    const existing = (await host.summaryComments(number)).find((x) => STATE_RE.test(x.body || ''));
    if (existing) await host.updateSummary(number, existing.id, md, existing);
    else await host.createSummary(number, md);
  }
  const total = runs.reduce((s, r) => s + r.summary.findings, 0);
  await host.setStatus(number, info, {
    name: 'the wrkr', key: 'the-wrkr', conclusion: c.conclusion,
    title: `${total} problem${total === 1 ? '' : 's'}; ${c.why}`,
    summary: md,
    annotations: inlineCandidates(runs, { max: 50 }).map((f) => ({ path: f.file, startLine: f.line, endLine: f.line, level: f.severity === 'high' || f.severity === 'critical' ? 'high' : 'medium', title: `${LABEL[f.check] ?? f.check}: ${f.title}`, message: f.message || f.title })),
  });
  log(`wrkr: posted to #${number}: the wrkr ${c.conclusion}, ${postedInline} new inline comment${postedInline === 1 ? '' : 's'}`);
  return { posted: true, conclusion: c.conclusion, inline: postedInline };
}
